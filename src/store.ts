import { dealContext, type Deal } from "./deal.js";
import { db } from "./db.js";
import { MARKETS, planRelease, type MarketCode, type MarketPlan, type TemplateId } from "./plan.js";
import { randomUUID } from "node:crypto";
import { artistCampaignContext, findBrandKit } from "./brand.js";
import { BriefSchema, directLook, restyle, type Brief, type Direction } from "./look.js";

// Data access shared by the REST routes and the agent's tools. Every query is scoped to the owner.

export const isId = (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id);
export const POST_STATUSES = ["draft", "approved", "scheduled", "posted"] as const;
export type PostStatus = (typeof POST_STATUSES)[number];
export const PLATFORMS = ["instagram", "tiktok", "youtube"] as const;
export const PROMOTIONS = ["organic", "boost"] as const;
export type Platform = (typeof PLATFORMS)[number];
export type Promotion = (typeof PROMOTIONS)[number];
export type CampaignWindow = { start: string; end: string };
type Schedule = { scheduledDate?: string; platform?: Platform; promotion?: Promotion };
export type PlanData = { markets: (MarketPlan & { posts: (MarketPlan["posts"][number] & Schedule & { status?: PostStatus })[] })[]; errors: unknown[]; releaseDate?: string; campaign?: CampaignWindow; brief?: Omit<Brief, "background"> & { background: Direction["background"] }; direction?: Direction };

export async function listSongs(owner: string) {
  const rows = await db()`select id, title, artist, analysis->'durationSec' as duration, analysis->'bpm' as bpm, analysis->'hook' as hook, created_at
    from songs where owner_id = ${owner} order by created_at desc limit 100`;
  return rows.map((r) => ({ songId: r.id as string, title: r.title as string | null, artist: r.artist as string | null, durationSec: r.duration, bpm: r.bpm, hook: r.hook, createdAt: r.created_at }));
}

export async function songContext(owner: string, songId: string) {
  if (!isId(songId)) return null;
  const [r] = await db()`select id, title, artist, analysis from songs where id = ${songId} and owner_id = ${owner}`;
  if (!r) return null;
  const a = r.analysis as { bpm: number; durationSec: number; hook: { start: number; end: number }; lyrics: { text: string }[]; peaks?: number[] };
  return { songId: r.id as string, title: r.title as string | null, artist: r.artist as string | null, bpm: a.bpm, durationSec: a.durationSec, hook: a.hook, lyrics: a.lyrics.map((l) => l.text).join("\n"), energy: energyNote(a) };
}

// A plain-words energy read for the creative director: how loud the hook is against the whole song.
function energyNote(a: { durationSec: number; hook: { start: number; end: number }; peaks?: number[] }) {
  const p = a.peaks;
  if (!p?.length) return undefined;
  const avg = (xs: number[]) => xs.reduce((x, y) => x + y, 0) / Math.max(1, xs.length);
  const hook = p.slice(Math.floor((a.hook.start / a.durationSec) * p.length), Math.ceil((a.hook.end / a.durationSec) * p.length));
  const ratio = avg(hook) / Math.max(1e-6, avg(p));
  const dyn = Math.max(...p) > 0 ? avg(p) / Math.max(...p) : 0;
  return `Hook is ${ratio > 1.25 ? "a big lift above" : ratio > 1.05 ? "a little louder than" : "about as loud as"} the rest of the song; overall the track is ${dyn > 0.6 ? "dense and loud" : dyn > 0.4 ? "moderately dynamic" : "quiet and dynamic"}.`;
}

export async function listPlans(owner: string) {
  const rows = await db()`select id, song_id, artist, title, data->'releaseDate' as release_date,
      exists (select 1 from offers o where o.plan_id = plans.id and o.accepted_by = plans.owner_id and o.status = 'accepted') as offer_accepted,
      (select coalesce(jsonb_agg(m->'market'), '[]') from jsonb_array_elements(data->'markets') m) as markets, created_at
    from plans where owner_id = ${owner} order by created_at desc limit 100`;
  return rows.map((r) => ({ planId: r.id as string, songId: r.song_id, song: { artist: r.artist, title: r.title }, markets: (r.markets as string[]).filter((m) => m in MARKETS), releaseDate: r.release_date ?? undefined, createdAt: r.created_at, offerAccepted: r.offer_accepted as boolean }));
}

export async function getPlan(owner: string, planId: string) {
  if (!isId(planId)) return null;
  const [r] = await db()`select p.*, accepted.id as offer_id, accepted.deal
    from plans p left join lateral (
      select o.id, o.deal from offers o where o.plan_id = p.id and o.accepted_by = p.owner_id and o.status = 'accepted'
      order by o.accepted_at desc nulls last, o.created_at desc, o.id limit 1
    ) accepted on true where p.id = ${planId} and p.owner_id = ${owner}`;
  if (!r) return null;
  const data = r.data as PlanData;
  // Earcut makes Romanian videos only: older plans may still hold English posts, which are left out.
  data.markets = data.markets.filter((m) => m.market in MARKETS);
  for (const m of data.markets) for (const p of m.posts) p.status ??= "draft";
  return { planId: r.id as string, songId: (r.song_id as string | null) ?? undefined, song: { artist: r.artist as string, title: r.title as string }, createdAt: r.created_at, ...data, offerAccepted: !!r.offer_id, deal: (r.deal as Deal | null) ?? undefined };
}

export async function createPlan(owner: string, req: { songId?: string; artist?: string; title?: string; genre?: string; markets: MarketCode[]; templates?: TemplateId[]; postsPerMarket?: number; releaseDate?: string; brief?: unknown }) {
  const parsedBrief = BriefSchema.safeParse(req.brief ?? {});
  if (!parsedBrief.success) throw new UserError("brief: " + parsedBrief.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; "));
  const brief = parsedBrief.data;
  const song = req.songId ? await songContext(owner, req.songId) : null;
  if (req.songId && !song) throw new UserError("song not found");
  const artist = req.artist ?? song?.artist ?? undefined;
  const title = req.title ?? song?.title ?? undefined;
  if (!artist || !title) throw new UserError("artist and title are required (or a song that has them)");
  const markets = req.markets.filter((m): m is MarketCode => m in MARKETS);
  if (!markets.length || markets.length > 10) throw new UserError(`markets: 1-10 of ${Object.keys(MARKETS).join(", ")}`);
  const kit = await findBrandKit(owner, artist);
  const artistContext = artistCampaignContext(kit, title);
  const genre = req.genre || kit?.details.genre;
  const [result, direction] = await Promise.all([
    planRelease({ artist, title, genre, lyrics: song?.lyrics || undefined, markets, templates: req.templates, postsPerMarket: req.postsPerMarket, releaseDate: req.releaseDate, artistContext }),
    directLook({ title, artist, genre, bpm: song?.bpm, energy: song?.energy, lyrics: song?.lyrics || undefined, artistContext }, brief),
  ]);
  if (!result.markets.length) throw new Error("planning failed: " + JSON.stringify(result.errors));
  const planId = randomUUID();
  const data: PlanData = { ...result, releaseDate: req.releaseDate, brief, direction };
  for (const m of data.markets) for (const p of m.posts) p.status = "draft";
  await db()`insert into plans (id, owner_id, song_id, artist, title, data) values (${planId}, ${owner}, ${song?.songId ?? null}, ${artist}, ${title}, ${db().json(data as never)})`;
  return (await getPlan(owner, planId))!;
}

export class UserError extends Error {}
export class OfferRequired extends UserError {
  constructor() { super("Video generation unlocks once a brand offer is accepted for this plan."); }
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const isDate = (value: string) => DATE.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;

export function campaignPostDate(window: CampaignWindow, post: { day: number; scheduledDate?: string }) {
  if (post.scheduledDate) return post.scheduledDate;
  const start = Date.parse(window.start);
  const days = (Date.parse(window.end) - start) / 86_400_000;
  const offset = Math.round(days * Math.max(0, Math.min(9, post.day + 3)) / 9);
  return new Date(start + offset * 86_400_000).toISOString().slice(0, 10);
}

export type PostPatch = { day?: number; time?: string; hook?: string; caption?: string; status?: PostStatus; scheduledDate?: string | null; platform?: Platform; promotion?: Promotion };

// Validate and apply edits; returns the updated plan. Throws UserError on bad input.
export async function updatePlan(owner: string, planId: string, edit: { releaseDate?: string | null; campaign?: CampaignWindow; post?: { market: string; index: number; patch: PostPatch } }) {
  const plan = await getPlan(owner, planId);
  if (!plan) throw new UserError("plan not found");
  const data: PlanData = { markets: plan.markets, errors: plan.errors, releaseDate: plan.releaseDate, campaign: plan.campaign, brief: plan.brief, direction: plan.direction };
  if (edit.releaseDate !== undefined) {
    if (edit.releaseDate !== null && !DATE.test(edit.releaseDate)) throw new UserError("releaseDate must be YYYY-MM-DD");
    data.releaseDate = edit.releaseDate ?? undefined;
  }
  if (edit.campaign !== undefined) {
    if (!plan.offerAccepted) throw new OfferRequired();
    const { start, end } = edit.campaign ?? {};
    if (typeof start !== "string" || typeof end !== "string" || !isDate(start) || !isDate(end) || start > end)
      throw new UserError("Choose a valid campaign start and end date.");
    data.campaign = { start, end };
    for (const market of data.markets) for (const post of market.posts) {
      if (post.scheduledDate && (post.scheduledDate < start || post.scheduledDate > end)) delete post.scheduledDate;
    }
  }
  if (edit.post) {
    const m = data.markets.find((x) => x.market === edit.post!.market);
    const p = m?.posts[edit.post.index];
    if (!m || !p) throw new UserError("post not found");
    const { day, time, hook, caption, status, scheduledDate, platform, promotion } = edit.post.patch;
    if (day !== undefined) { if (!Number.isInteger(day) || day < -3 || day > 6) throw new UserError("day must be -3..6"); p.day = day; }
    if (time !== undefined) { if (!HHMM.test(time)) throw new UserError("time must be HH:MM"); p.time = time; }
    if (hook !== undefined) { if (!hook.trim() || hook.length > 200) throw new UserError("hook must be 1-200 characters"); p.hook = hook.trim(); }
    if (caption !== undefined) { if (caption.length > 500) throw new UserError("caption max 500 characters"); p.caption = caption.trim(); }
    if (status !== undefined) { if (!POST_STATUSES.includes(status)) throw new UserError(`status: ${POST_STATUSES.join(", ")}`); p.status = status; }
    if (scheduledDate !== undefined || platform !== undefined || promotion !== undefined) {
      if (!plan.offerAccepted) throw new OfferRequired();
      if (scheduledDate === null) delete p.scheduledDate;
      else if (scheduledDate !== undefined) {
        const window = data.campaign;
        if (typeof scheduledDate !== "string" || !isDate(scheduledDate) || !window || scheduledDate < window.start || scheduledDate > window.end)
          throw new UserError("Choose a post date within the campaign.");
        p.scheduledDate = scheduledDate;
      }
      if (platform !== undefined) { if (!PLATFORMS.includes(platform)) throw new UserError("Choose a supported platform."); p.platform = platform; }
      if (promotion !== undefined) { if (!PROMOTIONS.includes(promotion)) throw new UserError("Choose organic or optional boost."); p.promotion = promotion; }
    }
  }
  await db()`update plans set data = ${db().json(data as never)} where id = ${planId} and owner_id = ${owner}`;
  return (await getPlan(owner, planId))!;
}

// Change the look of a plan's videos. "fresh" asks the creative director again (new shot list);
// otherwise only the fixed choices change and the footage stays.
export async function restylePlan(owner: string, planId: string, input: { brief?: unknown; fresh?: boolean }) {
  const plan = await getPlan(owner, planId);
  if (!plan) throw new UserError("plan not found");
  const saved = plan.brief?.background === "gradient" ? { ...plan.brief, background: "footage" } : plan.brief;
  const parsed = BriefSchema.safeParse(input.brief ?? saved ?? {});
  if (!parsed.success) throw new UserError("brief: " + parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; "));
  const brief = parsed.data;
  let direction: Direction;
  if (input.fresh || !plan.direction || brief.footageNotes !== plan.brief?.footageNotes) {
    const song = plan.songId ? await songContext(owner, plan.songId) : null;
    const kit = await findBrandKit(owner, plan.song.artist);
    const artistContext = [artistCampaignContext(kit, plan.song.title), plan.deal && dealContext(plan.deal)].filter(Boolean).join("\n\n") || undefined;
    direction = await directLook({ title: plan.song.title, artist: plan.song.artist, genre: kit?.details.genre, bpm: song?.bpm, energy: song?.energy, lyrics: song?.lyrics || undefined, artistContext }, brief);
  } else direction = restyle(plan.direction, brief);
  await db()`update plans set data = data || ${db().json({ brief, direction } as never)} where id = ${planId} and owner_id = ${owner}`;
  return (await getPlan(owner, planId))!;
}
