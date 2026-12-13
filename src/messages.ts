import { randomUUID } from "node:crypto";
import { db } from "./db.js";
import { signedLink } from "./media.js";
import { UserError } from "./store.js";

// Inbox between a brand and an artist, one thread per (offer, artist), like a booking chat.
// An artist can open a thread on any offer they can see (open, a bid to them, or one they applied to or won).
// A brand can write to an artist who applied, was bid, or won the offer. Reads are tracked per user and thread.
// Once a deal is agreed the artist can send drafts: a rendered campaign video posted in the thread, which the brand
// approves or sends back with notes (kind "review"). The draft keeps the version it was sent at, so later edits show.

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
  await sql`alter table messages add column if not exists kind text not null default 'text'`; // text | draft | review
  await sql`alter table messages add column if not exists video_id uuid references videos(id) on delete set null`;
  await sql`alter table messages add column if not exists video_version int`;
  await sql`alter table messages add column if not exists reply_to uuid`; // a review points at its draft
  await sql`alter table messages add column if not exists review text`; // on a draft: pending | approved | changes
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
           m.body as last_body, m.created_at as last_at, m.sender_id as last_sender, m.last_kind, m.last_review,
           (select count(*)::int from messages x where x.offer_id = t.offer_id and x.artist_id = t.artist_id and x.sender_id <> $1
              and x.created_at > coalesce((select read_at from thread_reads r where r.user_id = $1 and r.offer_id = t.offer_id and r.artist_id = t.artist_id), 'epoch')) as unread
    from threads t
    join offers o on o.id = t.offer_id
    join users a on a.id = t.artist_id
    join users b on b.id = o.owner_id
    left join lateral (select body, created_at, sender_id, kind as last_kind, review as last_review from messages x where x.offer_id = t.offer_id and x.artist_id = t.artist_id order by created_at desc limit 1) m on true
    where (o.owner_id = $1 or t.artist_id = $1) and t.artist_id <> o.owner_id
    order by coalesce(m.created_at, o.created_at) desc
    limit 200`, [userId]);
  return rows.map((r) => {
    const asBrand = r.owner_id === userId;
    return {
      offerId: r.offer_id, artistId: r.artist_id, product: r.product, brand: r.brand, status: r.status,
      with: asBrand ? r.artist_name : r.brand || r.brand_account, as: asBrand ? "brand" : "artist",
      last: r.last_at ? { body: preview(r.last_kind, r.last_review, r.last_body), at: r.last_at, mine: r.last_sender === userId } : null,
      unread: r.unread,
    };
  });
}

const preview = (kind: string, review: string | null, body: string) =>
  (kind === "draft" ? `Draft video${body ? `: ${body}` : ""}` : kind === "review" ? `${review === "approved" ? "Approved" : "Changes requested"}${body ? `: ${body}` : ""}` : body).slice(0, 140);

export async function unreadCount(userId: string) {
  const threads = await listThreads(userId);
  return threads.reduce((n, t) => n + t.unread, 0);
}

export async function readThread(userId: string, offerId: string, artistId: string) {
  const as = await access(userId, offerId, artistId);
  if (!as) return null;
  const [o] = await db().unsafe(`select o.deal->>'brand' as brand, o.deal->>'product' as product, o.status, o.amount, o.currency, o.budget, o.plan_id, o.accepted_by,
      ${name("a")} as artist_name from offers o join users a on a.id = $2 where o.id = $1`, [offerId, artistId]);
  const messages = await db()`select m.id, m.sender_id, m.body, m.created_at, m.kind, m.video_id, m.video_version, m.reply_to, m.review,
      v.market, v.post_index, v.template, v.rendered_version, v.current_version, v.file is not null as rendered
    from messages m left join videos v on v.id = m.video_id
    where m.offer_id = ${offerId} and m.artist_id = ${artistId} order by m.created_at limit 500`;
  await db()`insert into thread_reads (user_id, offer_id, artist_id) values (${userId}, ${offerId}, ${artistId})
    on conflict (user_id, offer_id, artist_id) do update set read_at = now()`;
  return {
    as, offer: { offerId, brand: o.brand, product: o.product, status: o.status, amount: o.amount === null ? null : Number(o.amount), currency: o.currency, budget: o.budget },
    with: as === "brand" ? o.artist_name : o.brand,
    // The plan whose videos the artist can send as drafts (only once the deal is agreed with this artist).
    draftPlanId: as === "artist" && o.status === "accepted" && o.accepted_by === artistId ? o.plan_id : null,
    messages: messages.map((m) => ({
      id: m.id, mine: m.sender_id === userId, body: m.body, at: m.created_at, kind: m.kind as "text" | "draft" | "review",
      ...(m.kind === "draft" ? { draft: m.video_id && m.rendered ? {
        videoId: m.video_id, label: `${m.market} · post ${Number(m.post_index) + 1}`, template: m.template,
        url: signedLink("video", m.video_id) + "&inline=1", status: (m.review ?? "pending") as "pending" | "approved" | "changes",
        // The artist edited or re-rendered the video after sending it.
        changedSince: m.rendered_version !== m.video_version,
      } : { removed: true as const, status: (m.review ?? "pending") as "pending" | "approved" | "changes" } } : {}),
      ...(m.kind === "review" ? { review: { decision: m.review as "approved" | "changes", draftId: m.reply_to } } : {}),
    })),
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

// The artist posts a rendered video from the agreed deal's plan as a draft for the brand to review.
export async function sendDraft(userId: string, offerId: string, artistId: string, videoId: string, note: string) {
  if (userId !== artistId) throw new UserError("only the artist can send drafts");
  const [o] = await db()`select plan_id from offers where id = ${offerId} and status = 'accepted' and accepted_by = ${artistId}`;
  if (!o?.plan_id) throw new UserError("drafts can be sent once the deal is agreed");
  const [v] = await db()`select id, rendered_version, current_version, file from videos
    where id = ${videoId} and owner_id = ${artistId} and plan_id = ${o.plan_id}`;
  if (!v) throw new UserError("pick a video from this campaign");
  if (!v.file || v.rendered_version !== v.current_version) throw new UserError("render the MP4 first, then send it");
  const [open] = await db()`select 1 from messages where offer_id = ${offerId} and artist_id = ${artistId} and kind = 'draft'
    and video_id = ${videoId} and video_version = ${v.rendered_version} and review = 'pending'`;
  if (open) throw new UserError("this version is already waiting for the brand");
  const id = randomUUID();
  await db()`insert into messages (id, offer_id, artist_id, sender_id, body, kind, video_id, video_version, review)
    values (${id}, ${offerId}, ${artistId}, ${userId}, ${note.trim().slice(0, 1000)}, 'draft', ${videoId}, ${v.rendered_version}, 'pending')`;
  await markRead(userId, offerId, artistId);
  return id;
}

// The brand approves a draft or asks for changes (a note is required for changes).
export async function reviewDraft(userId: string, offerId: string, artistId: string, draftId: string, decision: string, note: string) {
  if (decision !== "approved" && decision !== "changes") throw new UserError("decision must be approved or changes");
  const text = note.trim().slice(0, 2000);
  if (decision === "changes" && !text) throw new UserError("say what should change");
  if ((await access(userId, offerId, artistId)) !== "brand") throw new UserError("only the brand can review drafts");
  const id = randomUUID();
  await db().begin(async (tx) => {
    const [d] = await tx`update messages set review = ${decision} where id = ${draftId} and offer_id = ${offerId} and artist_id = ${artistId}
      and kind = 'draft' and review = 'pending' returning id`;
    if (!d) throw new UserError("this draft was already reviewed");
    await tx`insert into messages (id, offer_id, artist_id, sender_id, body, kind, reply_to, review)
      values (${id}, ${offerId}, ${artistId}, ${userId}, ${text}, 'review', ${draftId}, ${decision})`;
  });
  await markRead(userId, offerId, artistId);
  return id;
}

async function markRead(userId: string, offerId: string, artistId: string) {
  await db()`insert into thread_reads (user_id, offer_id, artist_id) values (${userId}, ${offerId}, ${artistId})
    on conflict (user_id, offer_id, artist_id) do update set read_at = now()`;
}
