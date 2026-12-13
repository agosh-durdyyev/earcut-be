import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { TransactionSql } from "postgres";
import { signedLink } from "./media.js";
import { validateOfferTerms } from "./offerValidation.js";
import { db } from "./db.js";
import { DealSchema } from "./deal.js";
import { UserError } from "./store.js";
import { actName, getProfiles } from "./profile.js";

// Brand marketplace.
// Open offers: a brand posts a detailed offer, artists apply with a song (plan) and a note, the brand approves or
// rejects. Bids: a brand sends an offer straight to one premium artist; the artist sees bids sorted by amount and
// accepts the one they want. Approval attaches the deal to the artist's plan (videos rebuild with the product).
// Earcut's business model: a small share of each deal (EARCUT_FEE). Money moves outside the product for now.

export const EARCUT_FEE = Number(process.env.EARCUT_FEE ?? 0.1);

export const OfferDetails = z.object({
  deliverables: z.coerce.number().int().min(1).max(50).default(3),
  deadline: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal("").transform(() => undefined)),
  dos: z.string().trim().max(600).default(""),
  donts: z.string().trim().max(600).default(""),
  usage: z.string().trim().max(200).default("Organic posts on the artist's TikTok, Instagram and YouTube for 30 days"),
  notes: z.string().trim().max(1000).default(""),
  // The person artists talk to about this offer (shown with an avatar on the offer card).
  contactName: z.string().trim().max(80).default(""),
  contactRole: z.string().trim().max(80).default(""),
});

type Row = Record<string, unknown> & { id: string; owner_id: string; target_user: string | null; status: string };

export async function listOffers(userId: string) {
  const rows = (await db()`select o.*, u.name as brand_name, u.picture as brand_picture, t.name as target_name, p.data->'campaign' as campaign from offers o
      join users u on u.id = o.owner_id left join users t on t.id = o.target_user left join plans p on p.id = o.plan_id
    where o.owner_id = ${userId}
       or (o.status = 'open' and (o.target_user is null or o.target_user = ${userId}))
       or o.accepted_by = ${userId}
       or exists (select 1 from applications a where a.offer_id = o.id and a.artist_id = ${userId})
    order by o.created_at desc limit 200`) as Row[];
  const ids = rows.map((r) => r.id);
  const apps = ids.length ? await db()`select a.*, s.title as song_title, s.id as song_id, p.data->'markets' as markets,
      k.source_url, k.style->'details' as artist_details from applications a
      left join plans p on p.id = a.plan_id left join songs s on s.id = p.song_id
      left join lateral (select source_url, style from brand_kits where owner_id = a.artist_id and lower(artist) = lower(s.artist) order by updated_at desc limit 1) k on true
    where a.offer_id in ${db()(ids)} order by a.created_at` : [];
  return rows.map((r) => {
    const mine = r.owner_id === userId;
    const myApp = apps.find((a) => a.offer_id === r.id && a.artist_id === userId);
    return {
      offerId: r.id, deal: r.deal, details: r.details ?? {}, budget: r.budget, amount: r.amount === null ? null : Number(r.amount), currency: r.currency,
      status: r.status, brandName: r.brand_name ?? "Brand",
      brandContact: { name: (r.details as { contactName?: string } | null)?.contactName || (r.brand_name as string | null) || "Brand team", role: (r.details as { contactRole?: string } | null)?.contactRole || null, picture: (r.brand_picture as string | null) ?? null },
      mine, bid: !!r.target_user, targetName: r.target_name ?? null, targetUser: mine ? r.target_user : null, acceptedBy: mine ? r.accepted_by : null,
      acceptedName: r.accepted_name ?? null, acceptedByMe: r.accepted_by === userId, planId: r.accepted_by === userId ? r.plan_id : null,
      invoice: r.status === "accepted" && (mine || r.accepted_by === userId),
      campaign: r.campaign ?? null, artistPaidAt: r.artist_paid_at ?? null,
      myApplication: myApp ? { status: myApp.status, note: myApp.note } : null,
      applications: mine ? apps.filter((a) => a.offer_id === r.id).map((a) => ({ applicationId: a.id, artistId: a.artist_id, artistName: a.artist_name, songTitle: a.song_title, evidence: {
        genre: a.artist_details?.genre, bio: a.artist_details?.bio, audience: a.artist_details?.audience,
        site: a.source_url, socials: a.artist_details?.socialLinks,
        markets: Array.isArray(a.markets) ? a.markets.map((m: { name?: string; market?: string }) => m.name ?? m.market).filter(Boolean) : [],
        audioUrl: a.song_id ? signedLink("audio", a.song_id, 3600) : undefined,
      }, note: a.note, status: a.status })) : [],
      createdAt: r.created_at,
    };
  });
}

export async function createOffer(owner: string, input: { deal?: unknown; details?: unknown; amount?: unknown; currency?: unknown; budget?: unknown; targetUser?: unknown }) {
  const deal = DealSchema.safeParse(input.deal);
  if (!deal.success) throw new UserError("offer: " + deal.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; "));
  const details = OfferDetails.safeParse(input.details ?? {});
  if (!details.success) throw new UserError("offer details: " + details.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; "));
  const amount = input.amount === undefined || input.amount === "" || input.amount === null ? null : Number(input.amount);
  if (amount !== null && (!Number.isFinite(amount) || amount < 0 || amount > 1e7)) throw new UserError("amount must be a number");
  validateOfferTerms(details.data.deadline, amount);
  const currency = typeof input.currency === "string" && /^[A-Z]{3}$/.test(input.currency) ? input.currency : "EUR";
  let target: string | null = null;
  if (typeof input.targetUser === "string" && input.targetUser) {
    const [t] = await db()`select id from users where id = ${input.targetUser} and premium`;
    if (!t) throw new UserError("bids can only go to premium artists");
    target = t.id;
  }
  const budget = typeof input.budget === "string" && input.budget.trim() ? input.budget.trim().slice(0, 60)
    : amount !== null ? `${currency} ${amount.toLocaleString("en")} for ${details.data.deliverables} videos` : null;
  const id = randomUUID();
  await db()`insert into offers (id, owner_id, deal, details, amount, currency, budget, target_user)
    values (${id}, ${owner}, ${db().json(deal.data as never)}, ${db().json(details.data as never)}, ${amount}, ${currency}, ${budget}, ${target})`;
  return id;
}

async function availablePlan(tx: TransactionSql, artist: string, planId: string) {
  const [p] = await tx`select song_id from plans where id = ${planId} and owner_id = ${artist} for update`;
  if (!p?.song_id) throw new UserError("pick a plan with one of your uploaded songs");
  const [accepted] = await tx`select 1 from offers where plan_id = ${planId} and status = 'accepted' and accepted_by = ${artist}`;
  if (accepted) throw new UserError("this plan already has an accepted offer");
}

async function award(tx: TransactionSql, offer: Row, artist: { id: string; name: string }, planId: string) {
  await tx`update offers set status = 'accepted', accepted_by = ${artist.id}, accepted_name = ${artist.name}, plan_id = ${planId}, accepted_at = now(), invoice_no = nextval('invoice_seq') where id = ${offer.id}`;
  await tx`update applications set status = case when artist_id = ${artist.id} then 'approved' else 'rejected' end where offer_id = ${offer.id} and status = 'pending'`;
}

// Artist applies to an open offer with one of their plans.
export async function applyToOffer(user: { sub: string; name?: string; email: string }, offerId: string, planId: string, note: string) {
  const name = await actName(user.sub, user.name ?? user.email);
  return db().begin(async (tx) => {
    const [o] = (await tx`select * from offers where id = ${offerId} for update`) as Row[];
    if (!o) throw new UserError("offer not found");
    if (o.owner_id === user.sub) throw new UserError("you can't apply to your own offer");
    if (o.status === "accepted" && o.accepted_by === user.sub && o.plan_id === planId) return "accepted";
    if (o.status !== "open") throw new UserError("this offer is no longer open");
    if (o.target_user && o.target_user !== user.sub) throw new UserError("this bid is for another artist");
    await availablePlan(tx, user.sub, planId);
    await tx`insert into applications (id, offer_id, artist_id, artist_name, plan_id, note) values (${randomUUID()}, ${offerId}, ${user.sub}, ${name}, ${planId}, ${note.slice(0, 500)})
      on conflict (offer_id, artist_id) do update set plan_id = excluded.plan_id, note = excluded.note, status = 'pending'`;
    if (!o.target_user) return "applied";
    await award(tx, o, { id: user.sub, name }, planId);
    return "accepted";
  });
}

// Brand decides on an application.
export async function decide(owner: string, applicationId: string, approve: boolean) {
  await db().begin(async (tx) => {
    const [o] = (await tx`select o.* from offers o join applications a on a.offer_id = o.id
      where a.id = ${applicationId} and o.owner_id = ${owner} for update of o`) as Row[];
    if (!o) throw new UserError("application not found");
    const [a] = await tx`select * from applications where id = ${applicationId}`;
    if (a.status === (approve ? "approved" : "rejected")) return;
    if (a.status !== "pending") throw new UserError("already decided");
    if (!approve) { await tx`update applications set status = 'rejected' where id = ${applicationId}`; return; }
    if (o.status !== "open") throw new UserError("this offer is already taken");
    if (!a.plan_id) throw new UserError("the artist's plan no longer exists");
    await availablePlan(tx, a.artist_id, a.plan_id);
    await award(tx, o, { id: a.artist_id, name: a.artist_name ?? "Artist" }, a.plan_id);
  });
}

export async function closeOffer(owner: string, offerId: string) {
  const [r] = await db()`delete from offers where id = ${offerId} and owner_id = ${owner} and status = 'open' returning id`;
  return !!r;
}

export async function recordArtistPayment(owner: string, offerId: string) {
  const [offer] = await db()`update offers set artist_paid_at = coalesce(artist_paid_at, now())
    where id = ${offerId} and owner_id = ${owner} and status = 'accepted' returning artist_paid_at`;
  return offer?.artist_paid_at ?? null;
}

export async function premiumArtists() {
  return db()`select id, coalesce(nullif(profile->'artist'->>'name', ''), name) as name from users where premium and role = 'artist' order by 2 limit 50`;
}

export async function invoiceData(userId: string, offerId: string) {
  const [o] = await db()`select o.*, b.name as brand_name, b.email as brand_email from offers o join users b on b.id = o.owner_id where o.id = ${offerId}`;
  if (!o || o.status !== "accepted" || (o.owner_id !== userId && o.accepted_by !== userId)) return null;
  const amount = o.amount === null ? 0 : Number(o.amount);
  const fee = Math.round(amount * EARCUT_FEE * 100) / 100;
  const brandProfile = (await getProfiles(o.owner_id)).brand;
  const artist = o.accepted_by ? (await getProfiles(o.accepted_by)).artist : undefined;
  const group = artist?.kind === "group" && artist.members.length ? artist : undefined;
  return {
    number: `EC-${new Date(o.accepted_at ?? o.created_at).getFullYear()}-${o.invoice_no ?? 1000}`,
    date: new Date(o.accepted_at ?? o.created_at), demo: String(o.owner_id).startsWith("demo-") || String(o.accepted_by).startsWith("demo-"),
    brand: (o.deal as { brand: string }).brand, brandAccount: brandProfile?.billingName || brandProfile?.company || o.brand_name,
    brandBilling: brandProfile ? { address: brandProfile.billingAddress, vatId: brandProfile.vatId, email: brandProfile.contactEmail } : null,
    artist: o.accepted_name ?? "Artist",
    payee: group ? group.payee || group.name : null,
    split: group ? group.members.map((m) => ({ name: m.name, role: m.role, share: m.share, amount: Math.round(amount * m.share) / 100 })) : [],
    product: (o.deal as { product: string }).product, details: o.details ?? {}, currency: o.currency ?? "EUR",
    artistFee: amount, earcutFee: fee, total: Math.round((amount + fee) * 100) / 100, feeRate: EARCUT_FEE,
  };
}
