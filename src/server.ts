import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import Anthropic from "@anthropic-ai/sdk";
import { writeHooks, type HookRequest } from "./claude.js";
import { analyzeSong, lrcLines, lyricsForWindow, timeLyrics, type Analysis } from "./analyze.js";
import { demoProductImage } from "./demoProducts.js";
import { authConfigured, currentUser, DEMO_USERS, demoSession, signInWithGoogle, type User } from "./auth.js";
import { getProfiles, profileFor, saveProfile } from "./profile.js";
import { listThreads, migrateMessages, readThread, sendMessage, unreadCount } from "./messages.js";
import { applyToOffer, closeOffer, createOffer, decide, invoiceData, listOffers, premiumArtists, recordArtistPayment } from "./offers.js";
import { invoicePdf } from "./invoice.js";
import { db, migrate, upsertUser, getRole, isRole, setRole } from "./db.js";
import { campaignPostDate, createPlan, getPlan, listPlans, OfferRequired, restylePlan, updatePlan, UserError, type CampaignWindow } from "./store.js";
import { getProductShots } from "./productshots.js";
import { planShotsState, videoShotsKey } from "./videoshots.js";
import { CLIP_DIR, footageConfigured, isClipName } from "./footage.js";
import { fetchAudio, LinkError, parseLink, spotifyMeta } from "./link.js";
import { addLyrics } from "./lyrics.js";
import { DEAL_DIR, isDealImageName, saveDealImage } from "./deal.js";
import { aiShotsConfigured, startAiShots } from "./aishots.js";
import { tidyTitle } from "./title.js";
import { editSequence, sequencePatch } from "./video-sequence.js";
import { addClip, deleteClip, listClips, splitMusicVideo, userClipFile } from "./clips.js";
import { agentRoutes } from "./agent.js";
import { getVideo, hasUsableFootage, listVideos, requireOfferForVideo, saveVideoVersion, videoForPost, type VideoSpec } from "./video.js";
import { editVideoText, videoTextPatch } from "./video-text.js";
import { enqueueRender, renderProgress, resumeRenders } from "./render.js";
import { fileSize, serveAudio, signedLink, verifyLink } from "./media.js";
import { addVoiceover, voiceoverEnabled, VoiceoverError } from "./voiceover.js";
import { deliverRegistrations, telegramConfigured } from "./telegram.js";
import { findBrandKit, brandInput, brandSource, inspectBrand, listBrandKits, saveBrandKit } from "./brand.js";
import { ZipArchive } from "archiver";
import { execFile } from "node:child_process";

function readFileTags(file: string, name: string): Promise<{ title?: string; artist?: string }> {
  return new Promise((resolve) => {
    execFile("ffprobe", ["-v", "error", "-show_entries", "format_tags=title,artist,album_artist", "-of", "json", file], { timeout: 10_000 }, (err, out) => {
      let t: Record<string, string> = {};
      try { if (!err) t = Object.fromEntries(Object.entries(JSON.parse(out).format?.tags ?? {}).map(([k, v]) => [k.toLowerCase(), String(v).trim()])); } catch { /* none */ }
      const base = name.replace(/\.[^.]+$/, "");
      const m = base.match(/^(.+?)\s+[-–—]\s+(.+)$/);
      resolve({ title: t.title || (m ? m[2] : undefined), artist: t.artist || t.album_artist || (m ? m[1] : undefined) });
    });
  });
}
import { MARKETS, TEMPLATES, type MarketCode, type PlanRequest } from "./plan.js";
import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { extname, join } from "node:path";
import { Readable } from "node:stream";

// Same root as clips, renders, voiceovers and deal images (UPLOAD_DIR), so one volume holds everything.
const UPLOADS = process.env.UPLOAD_DIR ?? join(process.cwd(), "uploads");
await mkdir(UPLOADS, { recursive: true });
await migrate();
await migrateMessages();

type Song = Analysis & { songId: string; file: string; title?: string; artist?: string; createdAt?: string; lyricsFrom?: string; revision?: string };
const isId = (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id);

// Rows are only visible to their owner; anything else looks like "not found".
async function loadSong(id: string, user: User): Promise<Song | null> {
  if (!isId(id)) return null;
  const [r] = await db()`select *, updated_at::text as revision from songs where id = ${id} and owner_id = ${user.sub}`;
  return r ? { songId: r.id, file: r.file, title: r.title ?? undefined, artist: r.artist ?? undefined, createdAt: r.created_at, ...r.analysis, revision: r.revision, lyricsFrom: r.source?.lyricsFrom ?? (r.analysis?.lyrics?.length ? "user" : undefined) } : null;
}
async function saveSongAnalysis(song: Song, owner: string) {
  const { songId, file: _f, title: _t, artist: _a, createdAt: _c, lyricsFrom, revision, ...analysis } = song;
  const sql = db();
  const rows = await sql`update songs set analysis = ${sql.json(analysis as never)}, updated_at = now(),
      source = coalesce(source, '{}'::jsonb) || ${sql.json({ lyricsFrom: lyricsFrom ?? null })}
    where id = ${songId} and owner_id = ${owner} and updated_at = ${revision!}::timestamptz returning id`;
  return rows.length > 0;
}
const pub = ({ file: _f, revision: _r, lyricArchive: _a, ...rest }: Song) => rest;

type Env = { Variables: { user: User } };
const app = new Hono<Env>();
app.use("*", cors({ origin: (o) => o ?? "*" }));
app.onError((err, c) => {
  if (err instanceof HTTPException) return err.getResponse();
  if (err instanceof OfferRequired) return c.json({ error: err.message }, 409);
  if (err instanceof UserError) return c.json({ error: err.message }, 400);
  if (err instanceof SyntaxError && /JSON/i.test(err.message)) return c.json({ error: "The request body isn't valid JSON." }, 400);
  console.error(err);
  return c.text("Internal Server Error", 500);
});

app.get("/health", async (c) => {
  let database = false;
  try { await db()`select 1`; database = true; } catch { /* reported below */ }
  return c.json({ ok: true, service: "earcut-be", auth: authConfigured(), database });
});

// Everything except health, sign-in and the market list needs a signed-in user.
const knownUsers = new Set<string>(); // users already upserted by this process
const OPEN = new Set(["/health", "/auth/google", "/auth/demo", "/markets"]);
app.use("*", async (c, next) => {
  if (c.req.method === "OPTIONS" || OPEN.has(c.req.path) || c.req.path.startsWith("/media/")) return next();
  const user = await currentUser(c);
  if (!user) return c.json({ error: "sign in required" }, 401);
  if (!knownUsers.has(user.sub)) { await upsertUser(user); knownUsers.add(user.sub); }
  c.set("user", user);
  await next();
});

// POST /auth/google { credential }  (ID token from Google Identity Services) -> { token, user }
app.post("/auth/google", async (c) => {
  const { credential, role } = (await c.req.json().catch(() => ({}))) as { credential?: string; role?: string };
  if (!credential) return c.json({ error: "credential is required" }, 400);
  try {
    const result = await signInWithGoogle(credential);
    const notify = telegramConfigured();
    const created = await upsertUser(result.user, notify);
    knownUsers.add(result.user.sub);
    if (created && notify) void deliverRegistrations();
    if (isRole(role)) await setRole(result.user.sub, role);
    return c.json({ ...result, user: { ...result.user, role: await getRole(result.user.sub) } });
  } catch (err) {
    return c.json({ error: (err as Error).message }, authConfigured() ? 401 : 503);
  }
});

// POST /auth/demo { role: "artist" | "brand" } -> { token, user }  (pitch demo accounts)
app.post("/auth/demo", async (c) => {
  const { role } = (await c.req.json().catch(() => ({}))) as { role?: string };
  if (role !== "artist" && role !== "brand") return c.json({ error: "role must be artist or brand" }, 400);
  try {
    const result = await demoSession(role);
    await upsertUser(result.user, false);
    knownUsers.add(result.user.sub);
    await setRole(result.user.sub, role);
    if (role === "brand") await seedDemoOffers(result.user.sub);
    else { await refreshDemoOffers(DEMO_USERS.brand.sub); await swapDemoSong(result.user.sub); await moveDemoFizzDeal(result.user.sub); await demoMotansOnly(result.user.sub); await demoMotansDeals(result.user.sub); await demoDropPentru(result.user.sub); }
    await seedDemoProfile(result.user.sub, role);
    return c.json({ ...result, user: { ...result.user, role } });
  } catch (err) { return c.json({ error: (err as Error).message }, 503); }
});

app.get("/auth/me", async (c) => c.json({ user: { ...c.get("user"), role: await getRole(c.get("user").sub) } }));
// Switch between the artist and brand Studio.
// Onboarding profile per role: GET -> { role, artist?, brand? }; PUT /profile/:role { ...fields } -> { profile }.
app.get("/profile", async (c) => c.json(await profileFor(c.get("user").sub)));
app.put("/profile/:role", async (c) => {
  const role = c.req.param("role");
  if (role !== "artist" && role !== "brand") return c.json({ error: "not found" }, 404);
  const r = await saveProfile(c.get("user").sub, role, await c.req.json().catch(() => ({})));
  return "error" in r ? c.json(r, 400) : c.json(r);
});

// Inbox: one thread per (offer, artist). GET /threads, GET /threads/unread, GET|POST /threads/:offerId/:artistId.
const isUserId = (id: string) => /^[\w.-]{1,128}$/.test(id);
app.get("/threads", async (c) => c.json({ threads: await listThreads(c.get("user").sub) }));
app.get("/threads/unread", async (c) => c.json({ unread: await unreadCount(c.get("user").sub) }));
app.get("/threads/:offerId/:artistId", async (c) => {
  const { offerId } = c.req.param();
  const artistId = c.req.param("artistId") === "me" ? c.get("user").sub : c.req.param("artistId");
  const t = isId(offerId) && isUserId(artistId) ? await readThread(c.get("user").sub, offerId, artistId) : null;
  return t ? c.json(t) : c.json({ error: "conversation not found" }, 404);
});
app.post("/threads/:offerId/:artistId", async (c) => {
  const { offerId } = c.req.param();
  const artistId = c.req.param("artistId") === "me" ? c.get("user").sub : c.req.param("artistId");
  if (!isId(offerId) || !isUserId(artistId)) return c.json({ error: "conversation not found" }, 404);
  const { body } = (await c.req.json().catch(() => ({}))) as { body?: unknown };
  try { return c.json({ id: await sendMessage(c.get("user").sub, offerId, artistId, typeof body === "string" ? body : "") }); }
  catch (err) { return c.json({ error: (err as Error).message }, err instanceof UserError ? 400 : 500); }
});

app.patch("/auth/role", async (c) => {
  const { role } = (await c.req.json().catch(() => ({}))) as { role?: string };
  if (!isRole(role)) return c.json({ error: "role must be artist or brand" }, 400);
  await setRole(c.get("user").sub, role);
  return c.json({ role });
});

app.get("/brand-kits", async (c) => c.json({ kits: await listBrandKits(c.get("user").sub) }));

app.post("/brand-kits/analyze", async (c) => {
  const request = brandSource.safeParse(await c.req.json().catch(() => null));
  if (!request.success) return c.json({ error: "Enter an artist name and a public website URL." }, 400);
  try {
    const draft = await inspectBrand(request.data);
    if (draft) return c.json({ ...request.data, ...draft });
    return c.json({ error: "There wasn’t enough readable content on that page. Try an About page or fill in the kit below." }, 422);
  } catch (error) {
    if (error instanceof Anthropic.RateLimitError) return c.json({ error: "Website analysis is busy. Try again shortly." }, 429);
    return c.json({ error: "Couldn’t read this website. Try another public page or fill in the kit below." }, 502);
  }
});

app.post("/brand-kits", async (c) => {
  const request = brandInput.safeParse(await c.req.json().catch(() => null));
  if (!request.success) {
    const field = request.error.issues[0];
    return c.json({ error: `Check ${field.path.join(" ") || "the brand kit"}. ${field.message}` }, 400);
  }
  return c.json(await saveBrandKit(c.get("user").sub, request.data));
});

// POST /hooks  { artist, title, genre?, lyrics?, template, count? } -> { hooks: Hook[] }
app.post("/hooks", async (c) => {
  const body = (await c.req.json()) as Partial<HookRequest>;
  if (!body.artist || !body.title || !body.template) {
    return c.json({ error: "artist, title and template are required" }, 400);
  }
  try {
    const hooks = await writeHooks(body as HookRequest);
    return c.json({ hooks });
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) return c.json({ error: "Anthropic credentials missing or invalid" }, 500);
    if (err instanceof Anthropic.RateLimitError) return c.json({ error: "Rate limited, try again" }, 429);
    if (err instanceof Anthropic.APIError) return c.json({ error: `Claude API error ${err.status}` }, 502);
    return c.json({ error: (err as Error).message }, 500);
  }
});

// POST /analyze  multipart: audio (file), lyrics?, title?, artist?, hookLength?
app.post("/analyze", async (c) => {
  const form = await c.req.parseBody();
  const audio = form.audio;
  if (!(audio instanceof File)) return c.json({ error: "audio file is required (field: audio)" }, 400);
  if (form.released !== "true" || form.rights !== "true")
    return c.json({ error: "Confirm the song is already released and you have rights to use it in a brand campaign." }, 400);
  const releaseLink = typeof form.releaseLink === "string" && form.releaseLink
    ? URL.parse(form.releaseLink) : null;
  const spotifyUrl = releaseLink?.origin === "https://open.spotify.com" && /^\/(?:intl-[a-z-]+\/)?track\/[A-Za-z0-9]{22}\/?$/.test(releaseLink.pathname)
    ? `${releaseLink.origin}${releaseLink.pathname}` : undefined;
  const songId = randomUUID();
  const ext = (extname(audio.name) || ".mp3").toLowerCase().replace(/[^.a-z0-9]/g, "");
  const isVideo = audio.type.startsWith("video/") || /^\.(mp4|mov|m4v|webm|mkv)$/.test(ext);
  let file = join(UPLOADS, songId + ext);
  await writeFile(file, Buffer.from(await audio.arrayBuffer()));
  let video: { src: string; duration: number } | undefined;
  if (isVideo) {
    const raw = file;
    file = join(UPLOADS, songId + ".mp3");
    try { video = await splitMusicVideo(raw, file); }
    catch { await rm(raw, { force: true }); return c.json({ error: "Couldn't read that video. Try an MP4 or MOV." }, 422); }
    await rm(raw, { force: true });
  }
  try {
    const analysis: Analysis & { video?: typeof video } = await analyzeSong(file, {
      lyrics: typeof form.lyrics === "string" ? form.lyrics : undefined,
      hookLengthSec: Number(form.hookLength) || undefined,
    });
    // fall back to the file's own tags, then the file name
    const tags = await readFileTags(file, audio.name);
    const artist = (typeof form.artist === "string" && form.artist.trim()) || tags.artist || null;
    const title = tidyTitle((typeof form.title === "string" && form.title.trim()) || tags.title || null, artist);
    if (video) analysis.video = video;
    const lyricsFrom = await addLyrics(analysis, { title, artist }, file);
    const source = { lyricsFrom, released: true, ...(spotifyUrl ? { url: spotifyUrl, platform: "spotify" } : {}) };
    await db()`insert into songs (id, owner_id, title, artist, file, analysis, source)
      values (${songId}, ${c.get("user").sub}, ${title}, ${artist}, ${file}, ${db().json(analysis as never)}, ${db().json(source as never)})`;
    return c.json({ ...pub({ songId, file, ...analysis, title: title ?? undefined, artist: artist ?? undefined }), source });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 422);
  }
});

// POST /analyze-link { url, rights: true, lyrics?, hookLength? }
// YouTube / SoundCloud -> song (same shape as /analyze). Spotify -> 422 with { metadata } to prefill an upload.
app.post("/analyze-link", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { url?: string; rights?: boolean; released?: boolean; lyrics?: string; hookLength?: number };
  try {
    const { url, platform } = parseLink(String(body.url ?? ""));
    if (platform === "spotify") {
      const metadata = await spotifyMeta(url);
      throw new LinkError("Spotify doesn't allow downloading audio, so we filled in the details. Add the song file to finish.", 422, { metadata, platform });
    }
    if (body.rights !== true || body.released !== true) throw new LinkError("Confirm the song is already released and you have rights to use it in a brand campaign.", 400);
    const songId = randomUUID();
    const file = join(UPLOADS, songId + ".mp3");
    const meta = await fetchAudio(url, file);
    try {
      const lyrics = (typeof body.lyrics === "string" && body.lyrics.trim()) || meta.lyrics;
      const analysis = await analyzeSong(file, { lyrics, hookLengthSec: Number(body.hookLength) || undefined });
      const artist = meta.artist?.slice(0, 200) || null, title = tidyTitle(meta.title?.slice(0, 200) || null, artist);
      const found = await addLyrics(analysis, { title, artist }, file);
      const source = { url, platform, released: true, artwork: meta.artwork, genre: meta.genre, lyricsFrom: body.lyrics?.trim() ? "user" : meta.lyrics ? "description" : found };
      await db()`insert into songs (id, owner_id, title, artist, file, analysis, source)
        values (${songId}, ${c.get("user").sub}, ${title}, ${artist}, ${file}, ${db().json(analysis as never)}, ${db().json(source as never)})`;
      return c.json({ ...pub({ songId, file, ...analysis, title: title ?? undefined, artist: artist ?? undefined }), source });
    } catch (err) {
      await rm(file, { force: true });
      throw err;
    }
  } catch (err) {
    if (err instanceof LinkError) return c.json({ error: err.message, ...(err.details as object | undefined) }, err.status as 400);
    return c.json({ error: (err as Error).message }, 422);
  }
});

app.get("/songs", async (c) => {
  const rows = await db()`select id, title, artist, analysis->'durationSec' as duration, analysis->'bpm' as bpm, (analysis ? 'video') as has_video, created_at
    from songs where owner_id = ${c.get("user").sub} order by created_at desc limit 100`;
  return c.json({ songs: rows.map((r) => ({ songId: r.id, title: r.title, artist: r.artist, durationSec: r.duration, bpm: r.bpm, hasVideo: !!r.has_video, createdAt: r.created_at })) });
});

app.get("/songs/:id", async (c) => {
  const song = await loadSong(c.req.param("id"), c.get("user"));
  if (!song) return c.json({ error: "song not found" }, 404);
  return c.json(pub(song));
});

// Match timed lyrics to the saved section or listen to that section of the recording.
app.post("/songs/:id/find-lyrics", async (c) => {
  const user = c.get("user");
  const song = await loadSong(c.req.param("id"), user);
  if (!song) return c.json({ error: "song not found" }, 404);
  const from = await addLyrics(song, { title: song.title, artist: song.artist }, song.file, true);
  if (!from) return c.json({ error: "No timed lyrics or clear vocals found in this section. You can paste the lines or upload a lyrics file." }, 404);
  song.lyricsFrom = from;
  if (!await saveSongAnalysis(song, user.sub)) return c.json({ error: "The song changed while lyrics were being found. Try again for the current section." }, 409);
  return c.json(pub(song));
});

// PATCH /songs/:id  { hook?: {start,end}, lyrics?: string }
app.patch("/songs/:id", async (c) => {
  const user = c.get("user");
  const song = await loadSong(c.req.param("id"), user);
  if (!song) return c.json({ error: "song not found" }, 404);
  const body = (await c.req.json()) as { hook?: { start: number; end: number }; lyrics?: string };
  if (body.hook) {
    if (!Number.isFinite(body.hook.start) || !Number.isFinite(body.hook.end)) return c.json({ error: "Enter a valid song section." }, 400);
    const start = Math.max(0, Math.min(body.hook.start, song.durationSec - 1));
    const end = Math.max(start + 1, Math.min(body.hook.end, song.durationSec));
    song.hook = { start, end, score: song.hook.score };
  }
  if (body.lyrics !== undefined) {
    if (typeof body.lyrics !== "string") return c.json({ error: "Lyrics must be text." }, 400);
    const text = body.lyrics.slice(0, 50_000);
    song.lyricsFrom = text.trim() ? "user" : undefined;
    song.lrc = lrcLines(text).length ? text : undefined;
    song.lyrics = timeLyrics(text, song.hook, song.bars);
    song.lyricArchive = undefined;
  } else if (body.hook) {
    if (!song.lrc && !song.lyricArchive && song.lyrics.length) song.lyricArchive = song.lyrics;
    song.lyrics = lyricsForWindow(song, song.hook);
    // Nothing known for the new section: look it up / listen to it now.
    if (!song.lyrics.length && song.lyricsFrom !== "user") {
      const from = await addLyrics(song, { title: song.title, artist: song.artist }, song.file, true).catch(() => null);
      if (from) {
        song.lyricsFrom = from;
        await db()`update songs set source = coalesce(source, '{}'::jsonb) || ${db().json({ lyricsFrom: from } as never)} where id = ${song.songId}`;
      }
    }
  }
  if (!await saveSongAnalysis(song, user.sub)) return c.json({ error: "The song changed while you were editing. Reload it and try again." }, 409);
  return c.json(pub(song));
});

app.get("/songs/:id/audio", async (c) => {
  const song = await loadSong(c.req.param("id"), c.get("user"));
  if (!song) return c.json({ error: "song not found" }, 404);
  return serveAudio(song.file, c.req.header("range"));
});
app.get("/markets", (c) => c.json({ markets: MARKETS, templates: TEMPLATES, footage: footageConfigured(), aiVideo: aiShotsConfigured() }));

// POST /plan  { songId? | artist+title, genre?, markets: MarketCode[], templates?, postsPerMarket?, releaseDate? }
app.post("/plan", async (c) => {
  const body = (await c.req.json()) as Partial<PlanRequest> & { songId?: string; releaseDate?: string; brief?: unknown };
  try {
    return c.json(await createPlan(c.get("user").sub, { ...body, markets: (body.markets ?? []) as MarketCode[] }));
  } catch (err) {
    if (err instanceof UserError) return c.json({ error: err.message }, err.message.includes("not found") ? 404 : 400);
    if (err instanceof Anthropic.APIError) return c.json({ error: `Claude API error ${err.status}` }, 502);
    return c.json({ error: (err as Error).message }, 500);
  }
});

// POST /plans/:id/restyle { brief?, fresh? } -> plan with a new creative direction; videos rebuild on next sync
app.post("/plans/:id/restyle", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { brief?: unknown; fresh?: boolean };
  try {
    return c.json(await restylePlan(c.get("user").sub, c.req.param("id"), body));
  } catch (err) {
    if (err instanceof UserError) return c.json({ error: err.message }, err.message.includes("not found") ? 404 : 400);
    return c.json({ error: (err as Error).message }, 500);
  }
});

app.get("/plans", async (c) => c.json({ plans: await listPlans(c.get("user").sub) }));

app.get("/plan/:id", async (c) => {
  const plan = await getPlan(c.get("user").sub, c.req.param("id"));
  return plan ? c.json(plan) : c.json({ error: "plan not found" }, 404);
});

// PATCH /plan/:id  { releaseDate?: "YYYY-MM-DD" | null }
// PATCH /plan/:id/posts  { market, index, day?, time?, hook?, caption?, status? }
app.patch("/plan/:id", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { releaseDate?: string | null; campaign?: CampaignWindow };
  return c.json(await updatePlan(c.get("user").sub, c.req.param("id"), { releaseDate: body.releaseDate, campaign: body.campaign }));
});
app.patch("/plan/:id/posts", async (c) => {
  const { market, index, ...patch } = (await c.req.json().catch(() => ({}))) as { market: string; index: number } & Record<string, unknown>;
  try { return c.json(await updatePlan(c.get("user").sub, c.req.param("id"), { post: { market, index: Number(index), patch } })); }
  catch (err) { return c.json({ error: (err as Error).message }, err instanceof UserError ? 400 : 500); }
});

app.route("/agent", agentRoutes);

// Videos: one per planned post. POST /videos { planId, market, index } -> video with its VideoSpec
app.post("/videos", async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { planId?: string; market?: string; index?: number };
  if (!b.planId || !b.market || b.index === undefined) return c.json({ error: "planId, market and index are required" }, 400);
  try {
    const video = await videoForPost(c.get("user").sub, b.planId, b.market, Number(b.index));
    return video ? c.json(present(video)) : c.json({ error: "video not found" }, 404);
  }
  catch (err) {
    if (err instanceof OfferRequired) throw err;
    return c.json({ error: (err as Error).message }, err instanceof UserError ? 400 : 500);
  }
});
// Never expose server paths; add progress and a signed download link when the MP4 is current.
function present<T extends { videoId: string; file: string | null; status: string; version: number; renderedVersion: number | null }>(v: T) {
  const { file, ...rest } = v;
  const fresh = !!file && v.status === "ready" && v.renderedVersion === v.version;
  return { ...rest, progress: renderProgress(v.videoId) ?? null, downloadUrl: fresh ? signedLink("video", v.videoId) : null, stale: !!file && v.renderedVersion !== v.version };
}
app.get("/videos", async (c) => {
  const owner = c.get("user").sub, planId = c.req.query("planId");
  const plan = planId ? await getPlan(owner, planId).catch(() => null) : null;
  const product = plan?.offerAccepted ? await getProductShots(plan.deal).catch(() => null) : null;
  const deal = plan?.offerAccepted && plan.direction?.background === "ai" ? plan.deal : undefined;
  const keys = deal ? plan!.markets.flatMap((m) => m.posts.flatMap((p, i) => ((p as { removed?: boolean }).removed ? [] : [videoShotsKey(plan!.planId, m.market, i, p.hook, deal)]))) : [];
  const generating = await planShotsState(keys).catch(() => null);
  return c.json({
    generating,
    videos: (await listVideos(owner, planId)).map((v) => present(v!)),
    voiceoverEnabled: voiceoverEnabled(),
    productShots: product?.state ? { ...product.state, ready: product.shots.length } : null,
  });
});
app.get("/videos/:id", async (c) => {
  const v = await getVideo(c.get("user").sub, c.req.param("id"));
  return v ? c.json(present(v)) : c.json({ error: "video not found" }, 404);
});
app.patch("/videos/:id/text", async (c) => {
  const owner = c.get("user").sub;
  const video = await getVideo(owner, c.req.param("id"));
  if (!video) return c.json({ error: "video not found" }, 404);
  await requireOfferForVideo(owner, video);
  const patch = videoTextPatch.safeParse(await c.req.json().catch(() => null));
  if (!patch.success) return c.json({ error: "Send a video version and text edits of 1–500 characters each." }, 400);
  const { version, edits } = patch.data;
  const conflict = "This video was updated. Reopen the editor to see the latest version.";
  if (video.version !== version) return c.json({ error: conflict }, 409);
  try {
    const spec = editVideoText(video.spec, edits);
    if (spec === video.spec) return c.json(present(video));
    if (!await saveVideoVersion(owner, video.videoId, version, spec)) return c.json({ error: conflict }, 409);
    const updated = await getVideo(owner, video.videoId);
    return updated ? c.json(present(updated)) : c.json({ error: "video not found" }, 404);
  } catch (err) {
    if (err instanceof UserError) return c.json({ error: err.message }, 400);
    throw err;
  }
});
// PATCH /videos/:id/sequence { version, hookEnd?, endStart?, cuts?, swap? } -> video (new version)
app.patch("/videos/:id/sequence", async (c) => {
  const owner = c.get("user").sub;
  const video = await getVideo(owner, c.req.param("id"));
  if (!video) return c.json({ error: "video not found" }, 404);
  await requireOfferForVideo(owner, video);
  const patch = sequencePatch.safeParse(await c.req.json().catch(() => null));
  if (!patch.success) return c.json({ error: "invalid sequence edit" }, 400);
  const conflict = "This video was updated. Reopen the editor to see the latest version.";
  if (video.version !== patch.data.version) return c.json({ error: conflict }, 409);
  try {
    const plan = video.planId ? await getPlan(owner, video.planId) : null;
    const spec = await editSequence(video.spec, patch.data, plan?.direction);
    if (!await saveVideoVersion(owner, video.videoId, video.version, spec)) return c.json({ error: conflict }, 409);
    const updated = await getVideo(owner, video.videoId);
    return updated ? c.json(present(updated)) : c.json({ error: "video not found" }, 404);
  } catch (err) {
    if (err instanceof UserError) return c.json({ error: err.message }, 400);
    throw err;
  }
});
app.post("/videos/:id/voiceover", async (c) => {
  const owner = c.get("user").sub;
  const video = await getVideo(owner, c.req.param("id"));
  if (!video) return c.json({ error: "video not found" }, 404);
  await requireOfferForVideo(owner, video);
  const raw = await c.req.text();
  const body: unknown = raw ? await c.req.json().catch(() => null) : {};
  if (!body || typeof body !== "object" || Array.isArray(body) || ("voiceId" in body && typeof body.voiceId !== "string")) {
    return c.json({ error: "Expected a JSON object with an optional voiceId string." }, 400);
  }
  try {
    const voiced = await addVoiceover(owner, video, (body as { voiceId?: string }).voiceId);
    return voiced ? c.json(present(voiced)) : c.json({ error: "video not found" }, 404);
  } catch (err) {
    if (err instanceof VoiceoverError) return c.json({ error: err.message }, err.status);
    console.error("voiceover failed", video.videoId, err);
    return c.json({ error: "Could not save the voiceover. Try again." }, 500);
  }
});
// Render to MP4 (queued; poll GET /videos/:id for status and progress)
app.post("/videos/:id/render", async (c) => {
  const v = await enqueueRender(c.get("user").sub, c.req.param("id"));
  return v ? c.json(present(v), 202) : c.json({ error: "video not found" }, 404);
});
// Render every video of a plan that has no current MP4
app.post("/plans/:id/render", async (c) => {
  const owner = c.get("user").sub;
  const plan = await getPlan(owner, c.req.param("id"));
  if (!plan) return c.json({ error: "plan not found" }, 404);
  if (!plan.offerAccepted) throw new OfferRequired();
  const vids = await listVideos(owner, plan.planId);
  let queued = 0;
  for (const v of vids) if (v && !(v.status === "ready" && v.renderedVersion === v.version)) { await enqueueRender(owner, v.videoId); queued++; }
  return c.json({ queued, total: vids.length }, 202);
});
// Signed link for the whole plan as a zip of finished MP4s
app.get("/plans/:id/pack-link", async (c) => {
  const plan = await getPlan(c.get("user").sub, c.req.param("id"));
  return plan ? c.json({ url: signedLink("pack", plan.planId, 3600) }) : c.json({ error: "plan not found" }, 404);
});

app.get("/media/video/:id", async (c) => {
  const id = c.req.param("id");
  if (!verifyLink("video", id, c.req.query("exp"), c.req.query("sig"))) return c.json({ error: "link expired or invalid" }, 403);
  const [v] = await db()`select v.file, v.market, v.post_index, v.template, vv.spec from videos v
    join video_versions vv on vv.video_id = v.id and vv.version = v.rendered_version where v.id = ${id}`;
  if (!v || !await hasUsableFootage(v.spec as VideoSpec)) return c.json({ error: "video not found" }, 404);
  const size = v?.file ? await fileSize(v.file) : 0;
  if (!size) return c.json({ error: "not rendered" }, 404);
  const name = `earcut-${v.market}-${v.post_index + 1}-${v.template}.mp4`;
  return new Response(Readable.toWeb(createReadStream(v.file)) as ReadableStream, { headers: { "content-type": "video/mp4", "content-length": String(size), "content-disposition": `${c.req.query("inline") ? "inline" : "attachment"}; filename="${name}"`, "cache-control": "private, max-age=3600" } });
});
app.get("/media/pack/:id", async (c) => {
  const id = c.req.param("id");
  if (!verifyLink("pack", id, c.req.query("exp"), c.req.query("sig"))) return c.json({ error: "link expired or invalid" }, 403);
  const [row] = await db()`select owner_id from plans where id = ${id}`;
  const plan = row ? await getPlan(row.owner_id, id) : null;
  if (!plan) return c.json({ error: "not found" }, 404);
  const rows = await db()`select v.file, v.market, v.post_index, v.template, vv.spec, vv.spec->'credits' as credits,
      vv.spec->'partner'->>'brand' as partner from videos v
    join video_versions vv on vv.video_id = v.id and vv.version = v.current_version
    where v.plan_id = ${id} and v.status = 'ready' and v.file is not null and v.rendered_version = v.current_version order by v.market, v.post_index`;
  const vetted = await Promise.all(rows.map(async (v) => await hasUsableFootage(v.spec as VideoSpec) ? v : null));
  const vids = vetted.filter((v) => v !== null);
  if (!vids.length) return c.json({ error: "No finished videos to download." }, 404);
  const zip = new ZipArchive({ store: true }); // MP4s don't compress further
  const lines = ["market,post,day,date,time,platform,promotion,template,hook,caption,file,ai_label"];
  const csv = (x: unknown) => `"${String(x ?? "").replace(/"/g, '""')}"`;
  for (const v of vids) {
    const name = `${v.market}/${v.post_index + 1}-${v.template}.mp4`;
    zip.file(v.file, { name });
    const p = plan.markets.find((m) => m.market === v.market)?.posts[v.post_index];
    const caption = p?.caption ?? "";
    const disclosed = v.partner && !/(^|\s)#ad\b/i.test(caption) ? `${caption} #ad`.trim() : caption;
    lines.push([v.market, v.post_index + 1, p?.day, p && plan.campaign ? campaignPostDate(plan.campaign, p) : "", p?.time, p?.platform, p?.promotion ?? "organic", v.template, p?.hook, disclosed, name, "AI-assisted: turn on the platform's AI-generated content label"].map(csv).join(","));
  }
  zip.append(lines.join("\n") + "\n", { name: "schedule.csv" });
  const credits = new Map<string, string>();
  for (const v of vids) for (const cr of (v.credits ?? []) as { author: string; page: string }[]) credits.set(cr.page, cr.author);
  const readme = ["Made with Earcut. Hooks, captions, edits and any voice are AI-assisted: when you post, turn on the platform's AI-generated content label (TikTok: 'AI-generated content'; Instagram: 'AI info'; YouTube: 'Altered or synthetic content'). Captions and times are suggestions: review before posting."];
  if (credits.size) readme.push("", "Footage credits (licence as stated on each source page: Wikimedia Commons, Pixabay or Pexels):", ...[...credits].map(([page, author]) => `- ${author}: ${page}`));
  const deal = plan.deal;
  if (deal && vids.some((v) => v.partner === deal.brand)) readme.push("", `Paid partnership with ${deal.brand} (${deal.product}). When you post, also switch on the platform's paid partnership / branded content setting. Campaign captions include #ad.`);
  readme.push("", "Some shots may be AI-generated (Google Veo via fal.ai) from the song's lyrics.");
  zip.append(readme.join("\n") + "\n", { name: "README.txt" });
  void zip.finalize();
  const slug = `${plan.song.artist ?? "earcut"}-${plan.song.title ?? "release"}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return new Response(Readable.toWeb(zip) as ReadableStream, { headers: { "content-type": "application/zip", "content-disposition": `attachment; filename="${slug || "earcut"}-pack.zip"` } });
});

// Signed, expiring audio link (for the browser player and the renderer). Supports range requests for seeking.
// Marketplace: brands post offers (or bid to premium artists), artists apply, brands approve; invoices as PDF.
app.get("/offers", async (c) => c.json({ offers: await listOffers(c.get("user").sub) }));
app.get("/artists/premium", async (c) => c.json({ artists: await premiumArtists() }));
app.post("/offers", async (c) => {
  if (await getRole(c.get("user").sub) !== "brand") return c.json({ error: "Switch to Brand Studio to post offers." }, 403);
  try { return c.json({ offerId: await createOffer(c.get("user").sub, (await c.req.json().catch(() => ({}))) as Record<string, unknown>) }); }
  catch (err) { return c.json({ error: (err as Error).message }, err instanceof UserError ? 400 : 500); }
});
app.post("/offers/:id/apply", async (c) => {
  const { planId, note } = (await c.req.json().catch(() => ({}))) as { planId?: string; note?: string };
  if (!planId || !isId(planId) || !isId(c.req.param("id"))) return c.json({ error: "pick one of your plans" }, 400);
  try { return c.json({ result: await applyToOffer(c.get("user"), c.req.param("id"), planId, typeof note === "string" ? note : "") }); }
  catch (err) { return c.json({ error: (err as Error).message }, err instanceof UserError ? (err.message.includes("not found") ? 404 : 409) : 500); }
});
app.post("/applications/:id/:decision", async (c) => {
  const decision = c.req.param("decision");
  if (!isId(c.req.param("id")) || (decision !== "approve" && decision !== "reject")) return c.json({ error: "not found" }, 404);
  try { await decide(c.get("user").sub, c.req.param("id"), decision === "approve"); return c.json({ ok: true }); }
  catch (err) { return c.json({ error: (err as Error).message }, err instanceof UserError ? 409 : 500); }
});
app.get("/offers/:id/invoice.pdf", async (c) => {
  if (!isId(c.req.param("id"))) return c.json({ error: "not found" }, 404);
  const data = await invoiceData(c.get("user").sub, c.req.param("id"));
  if (!data) return c.json({ error: "invoice not available" }, 404);
  const pdf = await invoicePdf(data);
  return new Response(new Uint8Array(pdf), { headers: { "content-type": "application/pdf", "content-disposition": `attachment; filename="earcut-${data.number}.pdf"` } });
});
app.post("/offers/:id/artist-payment", async (c) => {
  if (!isId(c.req.param("id"))) return c.json({ error: "accepted offer not found" }, 404);
  const paidAt = await recordArtistPayment(c.get("user").sub, c.req.param("id"));
  return paidAt ? c.json({ paidAt }) : c.json({ error: "accepted offer not found" }, 404);
});
app.delete("/offers/:id", async (c) => (isId(c.req.param("id")) && await closeOffer(c.get("user").sub, c.req.param("id"))) ? c.json({ ok: true }) : c.json({ error: "offer not found" }, 404));

// Brand deals: product image upload, then attach to a plan.
app.post("/deals/image", async (c) => {
  const form = await c.req.parseBody();
  if (!(form.image instanceof File)) return c.json({ error: "image file is required (field: image)" }, 400);
  try { return c.json({ url: await saveDealImage(form.image) }); }
  catch (err) { return c.json({ error: (err as Error).message }, 400); }
});
// AI shots: generate a shot set for this song (billable; runs in the background, progress on the song).
app.post("/songs/:id/ai-shots", async (c) => {
  const user = c.get("user");
  const song = await loadSong(c.req.param("id"), user);
  if (!song) return c.json({ error: "song not found" }, 404);
  const [accepted] = await db()`select 1 from plans p join offers o on o.plan_id = p.id and o.accepted_by = p.owner_id
    where p.song_id = ${song.songId} and p.owner_id = ${user.sub} and o.status = 'accepted' limit 1`;
  if (!accepted) throw new OfferRequired();
  if (!aiShotsConfigured()) return c.json({ error: "AI video isn't connected yet (HF_CREDENTIALS or FAL_KEY missing on the server)." }, 503);
  const body = (await c.req.json().catch(() => ({}))) as { count?: number; notes?: string; grade?: string };
  const kit = song.artist ? await findBrandKit(user.sub, song.artist) : null;
  const started = await startAiShots(user.sub, { songId: song.songId, title: song.title ?? "Untitled", artist: song.artist ?? "", lyrics: song.lyrics },
    { count: Number(body.count) || 4, notes: typeof body.notes === "string" ? body.notes : undefined, grade: typeof body.grade === "string" ? body.grade : undefined, facts: kit?.facts, replace: true });
  if (!started) return c.json({ error: "Couldn't start shots. Check the accepted offer or wait for generation to finish." }, 409);
  return c.json({ ok: true, state: "running" }, 202);
});

// Delete a video (its versions cascade) or a whole plan (its videos cascade), plus rendered MP4s.
app.delete("/videos/:id", async (c) => {
  const id = c.req.param("id");
  if (!isId(id)) return c.json({ error: "video not found" }, 404);
  const owner = c.get("user").sub;
  const [r] = await db()`delete from videos where id = ${id} and owner_id = ${owner} returning file, plan_id, market, post_index`;
  if (!r) return c.json({ error: "video not found" }, 404);
  if (r.file) await rm(r.file, { force: true });
  // Mark its post as removed so Rebuild doesn't bring the video back (indexes of other posts stay the same).
  if (r.plan_id) {
    const [p] = await db()`select data from plans where id = ${r.plan_id} and owner_id = ${owner}`;
    const mi = (p?.data?.markets ?? []).findIndex((m: { market: string }) => m.market === r.market);
    if (mi >= 0) await db()`update plans set data = jsonb_set(data, ${["markets", String(mi), "posts", String(r.post_index), "removed"]}::text[], 'true'::jsonb, false)
      where id = ${r.plan_id} and owner_id = ${owner}`;
  }
  return c.json({ ok: true });
});
app.delete("/plans/:id", async (c) => {
  const id = c.req.param("id");
  if (!isId(id)) return c.json({ error: "plan not found" }, 404);
  const owner = c.get("user").sub;
  const files = await db()`select file from videos where plan_id = ${id} and owner_id = ${owner} and file is not null`;
  const [r] = await db()`delete from plans where id = ${id} and owner_id = ${owner} returning id`;
  if (!r) return c.json({ error: "plan not found" }, 404);
  await Promise.all(files.map((f) => rm(f.file, { force: true })));
  return c.json({ ok: true });
});

// The artist's own clips. Upload one per request (multipart field "video").
app.get("/clips", async (c) => c.json({ clips: await listClips(c.get("user").sub) }));
app.post("/clips", async (c) => {
  const form = await c.req.parseBody();
  if (!(form.video instanceof File)) return c.json({ error: "video file is required (field: video)" }, 400);
  try { return c.json(await addClip(c.get("user").sub, form.video)); }
  catch (err) { return c.json({ error: (err as Error).message }, err instanceof UserError ? 400 : 500); }
});
app.delete("/clips/:id", async (c) => (await deleteClip(c.get("user").sub, c.req.param("id"))) ? c.json({ ok: true }) : c.json({ error: "clip not found" }, 404));
// Unguessable UUID names act as the capability: renders and previews load them without a session.
app.get("/media/userclip/:name", async (c) => {
  const m = /^([0-9a-f-]{36})\.mp4$/.exec(c.req.param("name"));
  if (!m || !isId(m[1])) return c.json({ error: "not found" }, 404);
  const res = await serveAudio(userClipFile(m[1]), c.req.header("range"));
  if (res.ok || res.status === 206) res.headers.set("cache-control", "private, max-age=86400");
  return res;
});

// Stock footage copies: public stock clips, content-addressed names, so no signature needed.
app.get("/media/deal/:name", async (c) => {
  const name = c.req.param("name");
  if (!isDealImageName(name)) return c.json({ error: "not found" }, 404);
  const file = join(DEAL_DIR, name);
  const info = await stat(file).catch(() => null);
  if (!info) return c.json({ error: "not found" }, 404);
  const type = name.endsWith(".png") ? "image/png" : name.endsWith(".webp") ? "image/webp" : "image/jpeg";
  return new Response(Readable.toWeb(createReadStream(file)) as ReadableStream, { headers: { "content-type": type, "cache-control": "public, max-age=604800, immutable" } });
});
app.get("/media/clip/:name", async (c) => {
  const name = c.req.param("name");
  if (!isClipName(name)) return c.json({ error: "not found" }, 404);
  const res = await serveAudio(join(CLIP_DIR, name), c.req.header("range"));
  if (res.ok || res.status === 206) res.headers.set("cache-control", "public, max-age=604800, immutable");
  return res;
});

app.get("/media/audio/:songId", async (c) => {
  const id = c.req.param("songId");
  if (!verifyLink("audio", id, c.req.query("exp"), c.req.query("sig"))) return c.json({ error: "link expired or invalid" }, 403);
  const [r] = await db()`select file from songs where id = ${id}`;
  if (!r) return c.json({ error: "not found" }, 404);
  const from = Number(c.req.query("from")), to = Number(c.req.query("to"));
  if (Number.isFinite(from) && Number.isFinite(to) && to > from && to - from <= 120) {
    const cut = join(UPLOADS, "previews", `${id}-${from.toFixed(2)}-${to.toFixed(2)}.mp3`);
    if (!(await stat(cut).catch(() => null))) {
      await mkdir(join(UPLOADS, "previews"), { recursive: true });
      const tmp = `${cut}.${randomUUID()}.mp3`;
      await new Promise<void>((ok, fail) => execFile("ffmpeg", ["-v", "error", "-y", "-ss", String(from), "-t", String(to - from), "-i", r.file, "-ac", "2", "-b:a", "128k", tmp], { timeout: 60_000 }, (e) => (e ? fail(e) : ok())));
      await rename(tmp, cut);
    }
    const res = await serveAudio(cut, c.req.header("range"));
    res.headers.set("cache-control", "private, max-age=86400");
    return res;
  }
  return serveAudio(r.file, c.req.header("range"));
});
app.get("/media/voiceover/:hash", async (c) => {
  const hash = c.req.param("hash");
  if (!verifyLink("voiceover", hash, c.req.query("exp"), c.req.query("sig"))) return c.json({ error: "link expired or invalid" }, 403);
  const [r] = await db()`select file from voiceovers where hash = ${hash}`;
  if (!r) return c.json({ error: "not found" }, 404);
  return serveAudio(r.file, c.req.header("range"));
});

app.post("/pack", (c) => c.json({ error: "not implemented yet" }, 501));
app.post("/render", (c) => c.json({ error: "not implemented yet" }, 501));

const port = Number(process.env.PORT ?? 8787);
const server = serve({ fetch: app.fetch, port }, () => {
  console.log(`earcut-be on http://localhost:${port}`);
  void resumeRenders();
  if (telegramConfigured()) {
    void deliverRegistrations();
    setInterval(() => void deliverRegistrations(), 15_000).unref();
  }
});

// Railway stops the old container with SIGTERM on every deploy: exit cleanly so it isn't reported as a crash.
for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 8000).unref(); });

// Demo accounts skip onboarding (fictional names; never overwrites a profile edited during the demo).
async function seedDemoProfile(userId: string, role: "artist" | "brand") {
  if ((await getProfiles(userId))[role]) return;
  const value = role === "artist"
    ? { discipline: "musician", kind: "solo", name: "Global Records roster (demo)", onboarded: true }
    : { company: "Fizz & Co", website: "", category: "Drinks", billingName: "Fizz & Co (demo brand)", onboarded: true };
  await saveProfile(userId, role, value);
}

// Demo brand offers: fictional brands and people (real brands next to real artists would imply partnerships that
// don't exist), written like real creator briefs: exact deliverables, do's and don'ts, usage rights, exclusivity,
// approval rounds, payment terms. Bump DEMO_OFFERS_VERSION to rewrite the demo offers already in the database.
const DEMO_OFFERS_VERSION = 3;
type DemoOffer = { deal: { brand: string; product: string; brief: string; cta: string; image?: string }; amount: number; days: number; deliverables: number; contact: [string, string]; dos: string; donts: string; usage: string; notes: string };
const DEMO_OFFERS: DemoOffer[] = [
  {
    deal: { brand: "Fizz & Co", product: "Sparkling Lime, 330 ml can", brief: "Summer launch of our new lime flavour. We want the moment the can opens to land on the beat: friends outdoors, golden hour, the song carrying the vibe. Not a TV ad: it should feel like your own post.", cta: "In Mega Image and Kaufland now" },
    amount: 800, days: 14, deliverables: 5, contact: ["Ioana Marin", "Brand manager"],
    dos: "Can visible and opened in the first 3 seconds\nOutdoors in daylight or golden hour\nTag @fizzandco and use #ad (#reclama in Romanian posts)\nTurn on the platform's paid-partnership label\nShow the label side of the can at least once",
    donts: "No alcohol in shot, and no mixing the drink with alcohol\nNo one under 18 on camera\nNo health or energy claims (\"healthy\", \"boosts energy\")\nNo other drink brands visible\nDon't pour it into a glass: keep the can in hand",
    usage: "Organic on your TikTok and Instagram for 30 days; we may reshare on @fizzandco with credit",
    notes: "Drafts to us 48 h before posting; up to 2 rounds of changes. Category exclusivity (soft drinks) from posting until 30 days after. Payment: 50% on acceptance, 50% within 15 days of the last post, against invoice. Send reach and views screenshots 7 days after each post.",
  },
  {
    deal: { brand: "Nordwind", product: "Pulse running sneakers", brief: "Pulse is built for the city at night. Show the sneakers moving to your song: walking out of the venue, dancing in the street, running for the last tram. Movement first, product second.", cta: "Run with Nordwind, link in bio" },
    amount: 1500, days: 10, deliverables: 6, contact: ["Andrei Pavel", "Partnerships lead"],
    dos: "Sneakers in motion in every video, at least one close-up of the sole\nNight city: streetlights, neon, wet asphalt\nUse our link in bio and the code NIGHT15 in the caption\nCut the steps on the beat where you can\nTag @nordwind and disclose with #ad",
    donts: "No driving or riding scenes\nNo other sportswear logos visible (cover or blur them)\nNo performance claims (\"run faster\", \"prevents injury\")\nNo filming on train tracks, roads in traffic or rooftops\nNo profanity in on-screen text",
    usage: "Organic for 30 days, plus Spark Ads on your posts for 60 days (we pay the media)",
    notes: "One shoot day is fine for all 6. Drafts 72 h before posting; 2 rounds of changes. Exclusivity: no other footwear brand for 60 days. Paid within 30 days of invoice after the last post. Keep the raw clips: we may ask for 3 for our own ads (paid separately).",
  },
  {
    deal: { brand: "Lumen", product: "Lumen X phone camera", brief: "Shot on Lumen X: your real life on tour. Concerts, backstage, the drive home at 3 am. Low light is where Lumen X shines, so we want the night shots.", cta: "Shot on Lumen X" },
    amount: 2000, days: 8, deliverables: 8, contact: ["Elena Dobre", "Creator partnerships"],
    dos: "Everything labelled \"Shot on Lumen X\" must really be filmed on the phone we send\nAt least 2 low-light shots per video (stage, backstage, street)\nShow the phone in hand in at least one shot\nCaption ends with #ShotOnLumenX #ad\nKeep the original footage for 90 days in case we need to verify it",
    donts: "No footage from other cameras or drones in a \"Shot on\" video\nNo beauty or face filters\nNo competitor phones visible\nDon't mention prices or specs we haven't approved\nNo fans filmed close-up without their consent",
    usage: "Organic plus Partnership ads (whitelisting) for 60 days; social only, no TV or outdoor",
    notes: "Phone is shipped to you and is yours to keep. Drafts 48 h before posting; 2 rounds of changes. Exclusivity: no other phone brand for 90 days. 30% on acceptance, 70% within 30 days after the last post.",
  },
  {
    deal: { brand: "Sunline Festival", product: "Summer 2027 festival pass", brief: "Early-bird passes for Sunline 2027 go on sale this month. Make people feel the festival before it happens: crowds, sunsets, your song as the soundtrack of the summer.", cta: "Early-bird passes at sunline.ro" },
    amount: 1200, days: 33, deliverables: 5, contact: ["Radu Stan", "Artist relations"],
    dos: "Use the official festival footage pack we share, or your own live footage\nMention early-bird pricing ends 31 January\nLink only to sunline.ro for tickets\nTag @sunlinefest and #ad",
    donts: "Don't name other artists on the 2027 line-up before we announce them\nNo resale or unofficial ticket links\nNo drug or heavy drinking references\nNo other festival names or merch\nNo drone footage over crowds that we didn't supply",
    usage: "Organic for 45 days; we may use the videos in our own paid social until the festival ends",
    notes: "Open to artists on our 2027 shortlist. Drafts 72 h before posting; 2 rounds of changes. Exclusivity: no other Romanian summer festival promo until 31 August 2027. Two festival passes for you on top of the fee. Paid within 30 days of invoice.",
  },
  {
    deal: { brand: "Ride", product: "Ride e-scooters, first ride free", brief: "Getting home after the gig without waiting for a taxi. Show the city at night, the freedom of the ride, and the free first ride with the code SONG.", cta: "Code SONG: your first ride is free" },
    amount: 600, days: 18, deliverables: 3, contact: ["Mihai Voicu", "Growth marketing"],
    dos: "Helmet on in every riding shot\nRide in bike lanes or on quiet streets\nShow the app unlock in at least one video\nCode SONG on screen and in the caption\nTag @ride.ro and #ad",
    donts: "No riding on sidewalks or pedestrian zones\nNo two people on one scooter\nNo phone in hand while riding\nNo riding after drinking, and no drinks in shot\nNo one under 18 riding",
    usage: "Organic for 30 days; promo code tracked for 60 days",
    notes: "Bonus: €1 per new rider who uses code SONG, paid monthly for 60 days. Drafts 48 h before posting; 1 round of changes. Payment within 14 days of the last post.",
  },
  {
    deal: { brand: "Pocket Studio", product: "Pocket Studio app, 3 months of Pro", brief: "Show how the song started: a beat sketched on your phone in the bus, backstage or in bed, then the finished track. Pocket Studio is where ideas start.", cta: "Get 3 months of Pro free, link in bio" },
    amount: 700, days: 20, deliverables: 4, contact: ["Vlad Ene", "Creator partnerships"],
    dos: "Show the app for real: a screen recording or the phone in hand\nStart from a rough idea in the app, end on the finished song\nMention the free 3 months of Pro and the link in bio\nTag @pocketstudio and use #ad",
    donts: "No features the app doesn't have (no \"AI writes your song\")\nDon't say the finished track was made only in Pocket Studio if it wasn't\nNo other music apps on screen\nDon't show other people's music in the app without their permission",
    usage: "Organic on your TikTok, Instagram and YouTube Shorts for 30 days; app store page reshare for 90 days",
    notes: "Pro account for you from day one. Drafts 48 h before posting; 2 rounds of changes. No exclusivity. Paid within 21 days of the last post; we report installs from your link weekly.",
  },
];
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const demoDetails = (o: DemoOffer) => ({ deliverables: o.deliverables, deadline: day(o.days), dos: o.dos, donts: o.donts, usage: o.usage, notes: o.notes, contactName: o.contact[0], contactRole: o.contact[1], demoVersion: DEMO_OFFERS_VERSION });

// Rewrites demo offers from an older version in place (same ids, so bids, applications, deals and threads stay).
// Returns whether the owner already has offers.
async function refreshDemoOffers(owner: string) {
  const existing = await db()`select id, deal, details from offers where owner_id = ${owner}`;
  for (const o of existing) {
    const seed = DEMO_OFFERS.find((d) => d.deal.brand === (o.deal as { brand?: string }).brand);
    if (!seed || (o.details as { demoVersion?: number } | null)?.demoVersion === DEMO_OFFERS_VERSION) continue;
    const image = await demoProductImage(seed.deal.brand);
    await db()`update offers set deal = deal || ${db().json({ ...seed.deal, ...(image ? { image } : {}) })}, details = ${db().json(demoDetails(seed))},
        amount = ${seed.amount}, currency = 'EUR', budget = ${`EUR ${seed.amount.toLocaleString("en")} for ${seed.deliverables} videos`} where id = ${o.id}`;
  }
  // Demo offers added in a later version (Pocket Studio in v3) are created for brands that were seeded before.
  if (existing.length) {
    const have = new Set(existing.map((o) => (o.deal as { brand?: string }).brand));
    for (const o of DEMO_OFFERS) if (!have.has(o.deal.brand)) await createDemoOffer(owner, o);
  }
  return existing.length > 0;
}
async function createDemoOffer(owner: string, o: DemoOffer) {
  const image = await demoProductImage(o.deal.brand);
  const id = await createOffer(owner, { deal: { ...o.deal, ...(image ? { image } : {}) }, details: demoDetails(o), amount: o.amount, currency: "EUR" });
  // createOffer keeps only the known detail fields: stamp the demo version so the refresh leaves it alone.
  await db()`update offers set details = details || ${db().json({ demoVersion: DEMO_OFFERS_VERSION })} where id = ${id}`;
}

// One-off, demo account only: the demo artist's song changed from "Cola Song" to "Pentru Totdeauna" (12 Dec).
// Moves the accepted deal and the applications to the new song's plans, carries the campaign dates over, then
// removes the old song, its plans and their renders. Does nothing once the old song is gone.
const DEMO_SONG_SWAP = { oldSong: "a0af5886-27a4-4be3-a9a2-dcdfa41f053d", plans: { "572f71ee-4c8a-4a61-aee6-2864defb86c7": "ed24b94d-91fb-4782-9859-351867f22a73", "5332f9e3-3966-4184-a369-a1ebe88853b0": "9428d317-d2a0-4d64-8a2d-7ab138b7f6a5" } };
async function swapDemoSong(artist: string) {
  const [old] = await db()`select id, file from songs where id = ${DEMO_SONG_SWAP.oldSong} and owner_id = ${artist}`;
  if (!old) return;
  const pairs = Object.entries(DEMO_SONG_SWAP.plans);
  const targets = await db()`select id from plans where id in ${db()(pairs.map(([, to]) => to))} and owner_id = ${artist}`;
  if (targets.length !== pairs.length) return;
  const files = await db()`select file from videos where plan_id in ${db()(pairs.map(([from]) => from))} and file is not null`;
  await db().begin(async (tx) => {
    for (const [from, to] of pairs) {
      await tx`update offers set plan_id = ${to} where plan_id = ${from}`;
      await tx`update applications set plan_id = ${to} where plan_id = ${from}`;
      await tx`update plans set data = data || jsonb_build_object('campaign', (select data->'campaign' from plans where id = ${from}))
        where id = ${to} and (select data ? 'campaign' from plans where id = ${from})`;
    }
    await tx`delete from plans where id in ${tx(pairs.map(([from]) => from))} and owner_id = ${artist}`;
    await tx`delete from songs where id = ${old.id} and owner_id = ${artist}`;
  });
  await Promise.all([old.file, ...files.map((f) => f.file)].filter(Boolean).map((f) => rm(f as string, { force: true })));
}

// One-off, demo account only (13 Dec): the Fizz & Co deal moves to a plan on "Versus" (The Motans) whose
// generated videos star a fictional man, and the brand has paid the artist. Does nothing once the old plan is gone.
const DEMO_FIZZ_MOVE = { offer: "03c27d77-a16d-4ca0-a958-631ec7817549", from: "367c8218-77ef-482a-8cea-bfd179bc57fb", to: "828bab50-0fa9-4ef6-8756-12eb819b4092" };
async function moveDemoFizzDeal(artist: string) {
  const { offer, from, to } = DEMO_FIZZ_MOVE;
  const plans = await db()`select id from plans where id in ${db()([from, to])} and owner_id = ${artist}`;
  if (plans.length !== 2) return;
  await db().begin(async (tx) => {
    await tx`update offers set plan_id = ${to}, artist_paid_at = coalesce(artist_paid_at, now()) where id = ${offer} and plan_id = ${from} and accepted_by = ${artist}`;
    await tx`update applications set plan_id = ${to} where plan_id = ${from}`;
    await tx`update plans set data = jsonb_set(data, '{brief}', coalesce(data->'brief', '{}'::jsonb) || '{"protagonist":"man"}'::jsonb) where id = ${to}`;
    await tx`delete from plans where id = ${from} and owner_id = ${artist}`;
  });
}

// One-off, demo account only (13 Dec): the demo is about The Motans. Nordwind moves to a "Versus" plan with a
// male lead; the Rouă Skin and Velour deals (on another artist's song) go back to open offers and their plans are
// removed. Does nothing once the old plans are gone.
const DEMO_MOTANS = {
  move: { offer: "e487ec1c-89a5-4f04-a312-e0e8a07e4a0b", from: "a5f0b731-bea8-48f6-b3d2-a5a2b0735ac4", to: "7ab13f0e-1dc5-47bb-8c6a-e34fc4163197" },
  reopen: [{ offer: "18676fe7-a99d-490d-9955-cd6e0447cd46", plan: "f99f370d-c98b-4e09-8e6d-65fae973d44a" }, { offer: "3205f96d-d3cc-4b16-87d2-504b648a0866", plan: "9428d317-d2a0-4d64-8a2d-7ab138b7f6a5" }],
};
async function demoMotansOnly(artist: string) {
  const { move, reopen } = DEMO_MOTANS;
  await db().begin(async (tx) => {
    const [to] = await tx`select id from plans where id = ${move.to} and owner_id = ${artist}`;
    const [from] = await tx`select id from plans where id = ${move.from} and owner_id = ${artist}`;
    if (to && from) {
      await tx`update offers set plan_id = ${move.to}, artist_paid_at = coalesce(artist_paid_at, now()) where id = ${move.offer} and plan_id = ${move.from} and accepted_by = ${artist}`;
      await tx`update applications set plan_id = ${move.to} where plan_id = ${move.from}`;
      await tx`update plans set data = jsonb_set(data, '{brief}', coalesce(data->'brief', '{}'::jsonb) || '{"protagonist":"man"}'::jsonb) where id = ${move.to}`;
      await tx`delete from plans where id = ${move.from} and owner_id = ${artist}`;
    }
    for (const r of reopen) {
      const [plan] = await tx`select id from plans where id = ${r.plan} and owner_id = ${artist}`;
      if (!plan) continue;
      await tx`update offers set status = 'open', accepted_by = null, accepted_name = null, plan_id = null, accepted_at = null, invoice_no = null, artist_paid_at = null
        where id = ${r.offer} and accepted_by = ${artist}`;
      await tx`delete from applications where offer_id = ${r.offer} and artist_id = ${artist}`;
      await tx`delete from plans where id = ${r.plan} and owner_id = ${artist}`;
    }
  });
}

// One-off, demo account only (13 Dec): no beauty deals for The Motans. The Rouă Skin and Velour bids are deleted
// (Velour is also gone from DEMO_OFFERS, so it isn't recreated); Ride and Pocket Studio become accepted, paid deals
// on "Versus" with a male lead. Each step does nothing once done.
const DEMO_DROP = ["18676fe7-a99d-490d-9955-cd6e0447cd46", "3205f96d-d3cc-4b16-87d2-504b648a0866"];
const DEMO_AWARD = [{ offer: "397bfcb6-9282-4846-a804-cdb99c4f9fd7", plan: "4d8b67aa-871a-428b-96a5-ae3f5cdcc231" }, { offer: "0e46feee-2a6c-48f8-ba1d-d8c93931077c", plan: "f63c8806-d2c8-442b-942c-17c89d590fff" }];
async function demoMotansDeals(artist: string) {
  await db().begin(async (tx) => {
    await tx`delete from offers where id in ${tx(DEMO_DROP)} and owner_id = ${DEMO_USERS.brand.sub}`;
    const [u] = await tx`select coalesce(nullif(profile->'artist'->>'name', ''), name) as name from users where id = ${artist}`;
    for (const a of DEMO_AWARD) {
      const [plan] = await tx`select id from plans where id = ${a.plan} and owner_id = ${artist}`;
      const [o] = await tx`select id from offers where id = ${a.offer} and status = 'open' and owner_id = ${DEMO_USERS.brand.sub}`;
      if (!plan || !o) continue;
      await tx`insert into applications (id, offer_id, artist_id, artist_name, plan_id, note, status) values (${randomUUID()}, ${a.offer}, ${artist}, ${u?.name ?? "Artist"}, ${a.plan}, '', 'approved')
        on conflict (offer_id, artist_id) do update set plan_id = excluded.plan_id, status = 'approved'`;
      await tx`update applications set status = 'rejected' where offer_id = ${a.offer} and artist_id <> ${artist} and status = 'pending'`;
      await tx`update offers set status = 'accepted', accepted_by = ${artist}, accepted_name = ${u?.name ?? "Artist"}, plan_id = ${a.plan}, accepted_at = now(),
        invoice_no = nextval('invoice_seq'), artist_paid_at = now() where id = ${a.offer}`;
      await tx`update plans set data = jsonb_set(data, '{brief}', coalesce(data->'brief', '{}'::jsonb) || '{"protagonist":"man"}'::jsonb) where id = ${a.plan}`;
    }
  });
}

// One-off, demo account only (13 Dec): the demo artist keeps only The Motans. Lumen moves to a "Versus" plan with a
// male lead, then "Pentru Totdeauna" (another artist's song), its plans and its audio file are removed.
const DEMO_DROP_SONG = { song: "c017d70b-1e0e-4dde-b3ff-6c8d33d9a4e9", offer: "02d0ca15-76a7-4362-8144-b387b304b7be", from: "ed24b94d-91fb-4782-9859-351867f22a73", to: "012c8503-d855-4180-837e-c2342c9dd8ce" };
async function demoDropPentru(artist: string) {
  const { song, offer, from, to } = DEMO_DROP_SONG;
  const [old] = await db()`select id, file from songs where id = ${song} and owner_id = ${artist}`;
  const [target] = await db()`select id from plans where id = ${to} and owner_id = ${artist}`;
  if (!old || !target) return;
  await db().begin(async (tx) => {
    await tx`update offers set plan_id = ${to}, artist_paid_at = coalesce(artist_paid_at, now()) where id = ${offer} and plan_id = ${from} and accepted_by = ${artist}`;
    await tx`update applications set plan_id = ${to} where plan_id = ${from}`;
    await tx`update plans set data = jsonb_set(data, '{brief}', coalesce(data->'brief', '{}'::jsonb) || '{"protagonist":"man"}'::jsonb) where id = ${to}`;
    await tx`delete from plans where song_id = ${song} and owner_id = ${artist} and id not in (select plan_id from offers where plan_id is not null)`;
    await tx`delete from songs where id = ${song} and owner_id = ${artist}`;
  });
  if (old.file) await rm(old.file as string, { force: true });
}

// The demo brand starts with these offers, open to every artist.
async function seedDemoOffers(owner: string) {
  if (await refreshDemoOffers(owner)) return;
  for (const o of DEMO_OFFERS) await createDemoOffer(owner, o);
}
