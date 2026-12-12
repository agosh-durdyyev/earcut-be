import { aiShotsConfigured, generateAiShots } from "./aishots.js";
import { DealSchema, dealContext, type Deal } from "./deal.js";
import { db } from "./db.js";
import { MARKETS, planRelease, type MarketCode, type MarketPlan, type TemplateId } from "./plan.js";
import { randomUUID } from "node:crypto";
import { artistCampaignContext, findBrandKit } from "./brand.js";
import { BriefSchema, directLook, restyle, type Brief, type Direction } from "./look.js";

// Data access shared by the REST routes and the agent's tools. Every query is scoped to the owner.

export const isId = (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id);
export const POST_STATUSES = ["draft", "approved", "scheduled", "posted"] as const;
export type PostStatus = (typeof POST_STATUSES)[number];
export type PlanData = { markets: (MarketPlan & { posts: (MarketPlan["posts"][number] & { status?: PostStatus })[] })[]; errors: unknown[]; releaseDate?: string; brief?: Brief; direction?: Direction; deal?: Deal };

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
      (select coalesce(jsonb_agg(m->'market'), '[]') from jsonb_array_elements(data->'markets') m) as markets, created_at
    from plans where owner_id = ${owner} order by created_at desc limit 100`;
  return rows.map((r) => ({ planId: r.id as string, songId: r.song_id, song: { artist: r.artist, title: r.title }, markets: r.markets as string[], releaseDate: r.release_date ?? undefined, createdAt: r.created_at }));
}

export async function getPlan(owner: string, planId: string) {
  if (!isId(planId)) return null;
  const [r] = await db()`select * from plans where id = ${planId} and owner_id = ${owner}`;
  if (!r) return null;
  const data = r.data as PlanData;
  for (const m of data.markets) for (const p of m.posts) p.status ??= "draft";
  return { planId: r.id as string, songId: (r.song_id as string | null) ?? undefined, song: { artist: r.artist as string, title: r.title as string }, createdAt: r.created_at, ...data };
}

export async function createPlan(owner: string, req: { songId?: string; artist?: string; title?: string; genre?: string; markets: MarketCode[]; templates?: TemplateId[]; postsPerMarket?: number; releaseDate?: string; brief?: unknown; deal?: unknown }) {
  const parsedBrief = BriefSchema.safeParse(req.brief ?? {});
  if (!parsedBrief.success) throw new UserError("brief: " + parsedBrief.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; "));
  const brief = parsedBrief.data;
  const parsedDeal = req.deal ? DealSchema.safeParse(req.deal) : null;
  if (parsedDeal && !parsedDeal.success) throw new UserError("brand deal: " + parsedDeal.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; "));
  const deal = parsedDeal?.data;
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
    planRelease({ artist, title, genre, lyrics: song?.lyrics || undefined, markets, templates: req.templates, postsPerMarket: req.postsPerMarket, releaseDate: req.releaseDate, artistContext: [artistContext, deal && dealContext(deal)].filter(Boolean).join("\n\n") || undefined }),
    directLook({ title, artist, genre, bpm: song?.bpm, energy: song?.energy, lyrics: song?.lyrics || undefined, artistContext }, brief),
  ]);
  if (!result.markets.length) throw new Error("planning failed: " + JSON.stringify(result.errors));
  const planId = randomUUID();
  const data: PlanData = { ...result, releaseDate: req.releaseDate, brief, direction, deal };
  // "AI shots" look: generate the song's shot set now (background; videos switch to it when it's ready).
  if (brief.background === "ai" && song?.songId && aiShotsConfigured()) {
    const [row] = await db()`select analysis->'aiShots' as shots, analysis->'aiShotsState'->>'state' as st, analysis->'lyrics' as lyrics from songs where id = ${song.songId}`;
    if (!(row?.shots as unknown[] | null)?.length && row?.st !== "running")
      void generateAiShots({ songId: song.songId, title, artist, lyrics: (row?.lyrics as { text: string }[] | null) ?? [] }, { count: 4, facts: kit?.facts, grade: direction.grade });
  }
  for (const m of data.markets) for (const p of m.posts) p.status = "draft";
  await db()`insert into plans (id, owner_id, song_id, artist, title, data) values (${planId}, ${owner}, ${song?.songId ?? null}, ${artist}, ${title}, ${db().json(data as never)})`;
  return (await getPlan(owner, planId))!;
}

export class UserError extends Error {}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export type PostPatch = { day?: number; time?: string; hook?: string; caption?: string; status?: PostStatus };

// Validate and apply edits; returns the updated plan. Throws UserError on bad input.
export async function updatePlan(owner: string, planId: string, edit: { releaseDate?: string | null; post?: { market: string; index: number; patch: PostPatch } }) {
  const plan = await getPlan(owner, planId);
  if (!plan) throw new UserError("plan not found");
  const data: PlanData = { markets: plan.markets, errors: plan.errors, releaseDate: plan.releaseDate, brief: plan.brief, direction: plan.direction, deal: plan.deal };
  if (edit.releaseDate !== undefined) {
    if (edit.releaseDate !== null && !DATE.test(edit.releaseDate)) throw new UserError("releaseDate must be YYYY-MM-DD");
    data.releaseDate = edit.releaseDate ?? undefined;
  }
  if (edit.post) {
    const m = data.markets.find((x) => x.market === edit.post!.market);
    const p = m?.posts[edit.post.index];
    if (!m || !p) throw new UserError("post not found");
    const { day, time, hook, caption, status } = edit.post.patch;
    if (day !== undefined) { if (!Number.isInteger(day) || day < -3 || day > 6) throw new UserError("day must be -3..6"); p.day = day; }
    if (time !== undefined) { if (!HHMM.test(time)) throw new UserError("time must be HH:MM"); p.time = time; }
    if (hook !== undefined) { if (!hook.trim() || hook.length > 200) throw new UserError("hook must be 1-200 characters"); p.hook = hook.trim(); }
    if (caption !== undefined) { if (caption.length > 500) throw new UserError("caption max 500 characters"); p.caption = caption.trim(); }
    if (status !== undefined) { if (!POST_STATUSES.includes(status)) throw new UserError(`status: ${POST_STATUSES.join(", ")}`); p.status = status; }
  }
  await db()`update plans set data = ${db().json(data as never)} where id = ${planId} and owner_id = ${owner}`;
  return (await getPlan(owner, planId))!;
}

// Change the look of a plan's videos. "fresh" asks the creative director again (new shot list);
// otherwise only the fixed choices change and the footage stays.
export async function restylePlan(owner: string, planId: string, input: { brief?: unknown; fresh?: boolean }) {
  const plan = await getPlan(owner, planId);
  if (!plan) throw new UserError("plan not found");
  const parsed = BriefSchema.safeParse(input.brief ?? plan.brief ?? {});
  if (!parsed.success) throw new UserError("brief: " + parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; "));
  const brief = parsed.data;
  let direction: Direction;
  if (input.fresh || !plan.direction || brief.footageNotes !== plan.brief?.footageNotes) {
    const song = plan.songId ? await songContext(owner, plan.songId) : null;
    const kit = await findBrandKit(owner, plan.song.artist);
    direction = await directLook({ title: plan.song.title, artist: plan.song.artist, genre: kit?.details.genre, bpm: song?.bpm, energy: song?.energy, lyrics: song?.lyrics || undefined, artistContext: artistCampaignContext(kit, plan.song.title) }, brief);
  } else direction = restyle(plan.direction, brief);
  const data: PlanData = { markets: plan.markets, errors: plan.errors, releaseDate: plan.releaseDate, brief, direction, deal: plan.deal };
  await db()`update plans set data = ${db().json(data as never)} where id = ${planId} and owner_id = ${owner}`;
  return (await getPlan(owner, planId))!;
}

// Attach, change or remove a plan's brand deal (videos pick it up on their next build).
export async function setPlanDeal(owner: string, planId: string, input: unknown) {
  const plan = await getPlan(owner, planId);
  if (!plan) throw new UserError("plan not found");
  let deal: Deal | undefined;
  if (input) {
    const parsed = DealSchema.safeParse(input);
    if (!parsed.success) throw new UserError("brand deal: " + parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; "));
    deal = parsed.data;
  }
  await db()`update plans set data = ${deal ? db()`jsonb_set(data, '{deal}', ${db().json(deal as never)}, true)` : db()`data - 'deal'`} where id = ${planId} and owner_id = ${owner}`;
  return (await getPlan(owner, planId))!;
}
