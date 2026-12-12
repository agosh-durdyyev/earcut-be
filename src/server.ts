import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import Anthropic from "@anthropic-ai/sdk";
import { writeHooks, type HookRequest } from "./claude.js";
import { analyzeSong, timeLyrics, type Analysis } from "./analyze.js";
import { authConfigured, currentUser, signInWithGoogle, type User } from "./auth.js";
import { db, migrate, upsertUser } from "./db.js";
import { planRelease, MARKETS, TEMPLATES, type MarketCode, type PlanRequest } from "./plan.js";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { extname, join } from "node:path";
import { Readable } from "node:stream";

const UPLOADS = join(process.cwd(), "uploads");
await mkdir(UPLOADS, { recursive: true });
await migrate();

type Song = Analysis & { songId: string; file: string; title?: string; artist?: string; createdAt?: string };
const isId = (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id);

// Rows are only visible to their owner; anything else looks like "not found".
async function loadSong(id: string, user: User): Promise<Song | null> {
  if (!isId(id)) return null;
  const [r] = await db()`select * from songs where id = ${id} and owner_id = ${user.sub}`;
  return r ? { songId: r.id, file: r.file, title: r.title ?? undefined, artist: r.artist ?? undefined, createdAt: r.created_at, ...r.analysis } : null;
}
async function saveSongAnalysis(song: Song) {
  const { songId: _i, file: _f, title: _t, artist: _a, createdAt: _c, ...analysis } = song;
  await db()`update songs set analysis = ${db().json(analysis as never)}, updated_at = now() where id = ${song.songId}`;
}
const pub = ({ file: _f, ...rest }: Song) => rest;

type Env = { Variables: { user: User } };
const app = new Hono<Env>();
app.use("*", cors({ origin: (o) => o ?? "*" }));

app.get("/health", async (c) => {
  let database = false;
  try { await db()`select 1`; database = true; } catch { /* reported below */ }
  return c.json({ ok: true, service: "earcut-be", auth: authConfigured(), database });
});

// Everything except health, sign-in and the market list needs a signed-in user.
const knownUsers = new Set<string>(); // users already upserted by this process
const OPEN = new Set(["/health", "/auth/google", "/markets"]);
app.use("*", async (c, next) => {
  if (c.req.method === "OPTIONS" || OPEN.has(c.req.path)) return next();
  const user = await currentUser(c);
  if (!user) return c.json({ error: "sign in required" }, 401);
  if (!knownUsers.has(user.sub)) { await upsertUser(user); knownUsers.add(user.sub); }
  c.set("user", user);
  await next();
});

// POST /auth/google { credential }  (ID token from Google Identity Services) -> { token, user }
app.post("/auth/google", async (c) => {
  const { credential } = (await c.req.json().catch(() => ({}))) as { credential?: string };
  if (!credential) return c.json({ error: "credential is required" }, 400);
  try {
    const result = await signInWithGoogle(credential);
    await upsertUser(result.user);
    return c.json(result);
  } catch (err) {
    return c.json({ error: (err as Error).message }, authConfigured() ? 401 : 503);
  }
});

app.get("/auth/me", (c) => c.json({ user: c.get("user") }));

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
  const songId = randomUUID();
  const ext = (extname(audio.name) || ".mp3").toLowerCase().replace(/[^.a-z0-9]/g, "");
  const file = join(UPLOADS, songId + ext);
  await writeFile(file, Buffer.from(await audio.arrayBuffer()));
  try {
    const analysis = await analyzeSong(file, {
      lyrics: typeof form.lyrics === "string" ? form.lyrics : undefined,
      hookLengthSec: Number(form.hookLength) || undefined,
    });
    const title = typeof form.title === "string" && form.title ? form.title : null;
    const artist = typeof form.artist === "string" && form.artist ? form.artist : null;
    await db()`insert into songs (id, owner_id, title, artist, file, analysis)
      values (${songId}, ${c.get("user").sub}, ${title}, ${artist}, ${file}, ${db().json(analysis as never)})`;
    return c.json(pub({ songId, file, ...analysis, title: title ?? undefined, artist: artist ?? undefined }));
  } catch (err) {
    return c.json({ error: (err as Error).message }, 422);
  }
});

app.get("/songs", async (c) => {
  const rows = await db()`select id, title, artist, analysis->'durationSec' as duration, analysis->'bpm' as bpm, created_at
    from songs where owner_id = ${c.get("user").sub} order by created_at desc limit 100`;
  return c.json({ songs: rows.map((r) => ({ songId: r.id, title: r.title, artist: r.artist, durationSec: r.duration, bpm: r.bpm, createdAt: r.created_at })) });
});

app.get("/songs/:id", async (c) => {
  const song = await loadSong(c.req.param("id"), c.get("user"));
  if (!song) return c.json({ error: "song not found" }, 404);
  return c.json(pub(song));
});

// PATCH /songs/:id  { hook?: {start,end}, lyrics?: string }  — user moves the hook handles or edits lyrics
app.patch("/songs/:id", async (c) => {
  const song = await loadSong(c.req.param("id"), c.get("user"));
  if (!song) return c.json({ error: "song not found" }, 404);
  const body = (await c.req.json()) as { hook?: { start: number; end: number }; lyrics?: string };
  if (body.hook) {
    const start = Math.max(0, Math.min(body.hook.start, song.durationSec - 1));
    const end = Math.max(start + 1, Math.min(body.hook.end, song.durationSec));
    song.hook = { start, end, score: song.hook.score };
  }
  if (body.hook || body.lyrics !== undefined) {
    const text = body.lyrics ?? song.lyrics.map((l) => l.text).join("\n");
    song.lyrics = timeLyrics(text, song.hook, song.bars);
  }
  await saveSongAnalysis(song);
  return c.json(pub(song));
});

app.get("/songs/:id/audio", async (c) => {
  const song = await loadSong(c.req.param("id"), c.get("user"));
  if (!song) return c.json({ error: "song not found" }, 404);
  const type = song.file.endsWith(".wav") ? "audio/wav" : song.file.endsWith(".m4a") ? "audio/mp4" : "audio/mpeg";
  return new Response(Readable.toWeb(createReadStream(song.file)) as ReadableStream, { headers: { "content-type": type } });
});
app.get("/markets", (c) => c.json({ markets: MARKETS, templates: TEMPLATES }));

// POST /plan  { songId? | artist+title, genre?, lyrics?, markets: MarketCode[], templates?, postsPerMarket? }
//   -> { planId, song, markets: MarketPlan[], errors }
app.post("/plan", async (c) => {
  const body = (await c.req.json()) as Partial<PlanRequest> & { songId?: string };
  const song = body.songId ? await loadSong(body.songId, c.get("user")) : null;
  if (body.songId && !song) return c.json({ error: "song not found" }, 404);
  const artist = body.artist ?? song?.artist;
  const title = body.title ?? song?.title;
  const lyrics = body.lyrics ?? (song?.lyrics.length ? song.lyrics.map((l) => l.text).join("\n") : undefined);
  const markets = (body.markets ?? []).filter((m): m is MarketCode => m in MARKETS);
  if (!artist || !title) return c.json({ error: "artist and title are required (or a songId that has them)" }, 400);
  if (!markets.length || markets.length > 10) return c.json({ error: `markets: 1-10 of ${Object.keys(MARKETS).join(", ")}` }, 400);
  try {
    const result = await planRelease({ artist, title, genre: body.genre, lyrics, markets, templates: body.templates, postsPerMarket: body.postsPerMarket });
    if (!result.markets.length) return c.json({ error: "planning failed", details: result.errors }, 502);
    const planId = randomUUID();
    const [row] = await db()`insert into plans (id, owner_id, song_id, artist, title, data)
      values (${planId}, ${c.get("user").sub}, ${song?.songId ?? null}, ${artist}, ${title}, ${db().json(result as never)})
      returning created_at`;
    return c.json({ planId, songId: song?.songId, song: { artist, title }, createdAt: row.created_at, ...result });
  } catch (err) {
    if (err instanceof Anthropic.APIError) return c.json({ error: `Claude API error ${err.status}` }, 502);
    return c.json({ error: (err as Error).message }, 500);
  }
});

app.get("/plans", async (c) => {
  const rows = await db()`select id, song_id, artist, title, jsonb_array_length(data->'markets') as markets, created_at
    from plans where owner_id = ${c.get("user").sub} order by created_at desc limit 100`;
  return c.json({ plans: rows.map((r) => ({ planId: r.id, songId: r.song_id, song: { artist: r.artist, title: r.title }, marketCount: r.markets, createdAt: r.created_at })) });
});

app.get("/plan/:id", async (c) => {
  const id = c.req.param("id");
  if (!isId(id)) return c.json({ error: "plan not found" }, 404);
  const [r] = await db()`select * from plans where id = ${id} and owner_id = ${c.get("user").sub}`;
  if (!r) return c.json({ error: "plan not found" }, 404);
  return c.json({ planId: r.id, songId: r.song_id ?? undefined, song: { artist: r.artist, title: r.title }, createdAt: r.created_at, ...r.data });
});

app.post("/pack", (c) => c.json({ error: "not implemented yet" }, 501));
app.post("/render", (c) => c.json({ error: "not implemented yet" }, 501));

const port = Number(process.env.PORT ?? 8787);
serve({ fetch: app.fetch, port }, () => console.log(`earcut-be on http://localhost:${port}`));
