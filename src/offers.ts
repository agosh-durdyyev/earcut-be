import { randomUUID } from "node:crypto";
import { db } from "./db.js";
import { DealSchema } from "./deal.js";
import { setPlanDeal, UserError } from "./store.js";

// Brand offers: a brand posts a deal, any artist can accept it onto one of their plans (the deal attaches, the
// videos rebuild with the product). Earcut sits in the middle; payment stays outside the product for now.

export type Offer = { offerId: string; deal: unknown; budget: string | null; status: string; brandName: string; mine: boolean; acceptedByMe: boolean; acceptedName: string | null; planId: string | null; createdAt: string };

export async function listOffers(user: string): Promise<Offer[]> {
  const rows = await db()`select o.*, u.name as brand_name from offers o join users u on u.id = o.owner_id
    where o.status = 'open' or o.owner_id = ${user} or o.accepted_by = ${user} order by o.created_at desc limit 100`;
  return rows.map((r) => ({ offerId: r.id, deal: r.deal, budget: r.budget, status: r.status, brandName: r.brand_name ?? "Brand", mine: r.owner_id === user,
    acceptedByMe: r.accepted_by === user, acceptedName: r.accepted_name, planId: r.accepted_by === user ? r.plan_id : null, createdAt: r.created_at }));
}

export async function createOffer(owner: string, input: { deal?: unknown; budget?: unknown }) {
  const parsed = DealSchema.safeParse(input.deal);
  if (!parsed.success) throw new UserError("offer: " + parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; "));
  const budget = typeof input.budget === "string" ? input.budget.trim().slice(0, 60) || null : null;
  const id = randomUUID();
  await db()`insert into offers (id, owner_id, deal, budget) values (${id}, ${owner}, ${db().json(parsed.data as never)}, ${budget})`;
  return id;
}

export async function acceptOffer(user: { sub: string; name?: string; email: string }, offerId: string, planId: string) {
  const [o] = await db()`select * from offers where id = ${offerId}`;
  if (!o) throw new UserError("offer not found");
  if (o.status !== "open") throw new UserError("this offer is no longer open");
  if (o.owner_id === user.sub) throw new UserError("you can't accept your own offer");
  const plan = await setPlanDeal(user.sub, planId, o.deal); // throws "plan not found" for someone else's plan
  await db()`update offers set status = 'accepted', accepted_by = ${user.sub}, accepted_name = ${user.name ?? user.email}, plan_id = ${planId} where id = ${offerId} and status = 'open'`;
  return plan;
}

export async function closeOffer(owner: string, offerId: string) {
  const [r] = await db()`delete from offers where id = ${offerId} and owner_id = ${owner} and status = 'open' returning id`;
  return !!r;
}
