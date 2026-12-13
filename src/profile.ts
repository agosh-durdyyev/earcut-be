import { z } from "zod";
import { db, getRole } from "./db.js";

// Per-account profile filled in at onboarding (stored in users.profile, one shape per role).
// Artist: what they make, solo or group, the act name used on deals and invoices, members with an informal payout
// share, and who receives brand payments. Earcut doesn't move money: the split is a record the members agreed on.
// Brand: company and billing details for invoices.

const url = z.string().trim().max(300).default("");
const text = (n: number) => z.string().trim().max(n).default("");

export const DISCIPLINES = ["musician", "dj", "filmmaker", "dancer", "photographer", "other"] as const;
export const MUSIC = new Set(["musician", "dj"]);

const Member = z.object({ name: z.string().trim().min(1).max(80), role: text(60), share: z.coerce.number().min(0).max(100).default(0) });

export const ArtistProfile = z.object({
  discipline: z.enum(DISCIPLINES).default("musician"),
  kind: z.enum(["solo", "group"]).default("solo"),
  name: text(120),
  members: z.array(Member).max(12).default([]),
  payee: text(120),            // the member or band company that receives brand payments
  authorized: z.boolean().default(false), // "I'm allowed to accept deals for the group"
  site: url,
  portfolio: url,
  socials: z.object({ instagram: url, tiktok: url, youtube: url }).partial().default({}),
  onboarded: z.boolean().default(false),
}).superRefine((p, ctx) => {
  if (p.kind !== "group") return;
  if (p.members.length < 2) ctx.addIssue({ code: "custom", path: ["members"], message: "add at least two members" });
  const total = p.members.reduce((s, m) => s + m.share, 0);
  if (p.members.length && Math.abs(total - 100) > 0.5) ctx.addIssue({ code: "custom", path: ["members"], message: `shares add up to ${total}%, not 100%` });
  if (p.onboarded && !p.authorized) ctx.addIssue({ code: "custom", path: ["authorized"], message: "confirm you can accept deals for the group" });
});

export const BrandProfile = z.object({
  company: text(120),
  website: url,
  category: text(60),
  billingName: text(160),
  billingAddress: text(300),
  vatId: text(40),
  contactEmail: z.string().trim().max(200).email().or(z.literal("")).default(""),
  onboarded: z.boolean().default(false),
});

export type Artist = z.infer<typeof ArtistProfile>;
export type Brand = z.infer<typeof BrandProfile>;
export type Profiles = { artist?: Artist; brand?: Brand };

// Both role profiles live side by side, so switching role never loses the other one.
export async function getProfiles(userId: string): Promise<Profiles> {
  const [r] = await db()`select profile from users where id = ${userId}`;
  return (r?.profile ?? {}) as Profiles;
}

export async function saveProfile(userId: string, role: "artist" | "brand", input: unknown) {
  const parsed = (role === "artist" ? ArtistProfile : BrandProfile).safeParse(input ?? {});
  if (!parsed.success) return { error: parsed.error.issues.map((i) => `${i.path.join(".") || "profile"}: ${i.message}`).join("; ") };
  const value = parsed.data as Artist | Brand;
  await db()`update users set profile = coalesce(profile, '{}'::jsonb) || ${db().json({ [role]: value } as never)} where id = ${userId}`;
  return { profile: value };
}

// The name shown on applications, accepted deals and invoices: the act name, else the Google name.
export async function actName(userId: string, fallback: string) {
  const a = (await getProfiles(userId)).artist;
  return a?.name?.trim() || fallback;
}

export async function profileFor(userId: string) {
  return { role: await getRole(userId), ...(await getProfiles(userId)) };
}
