import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import Anthropic from "@anthropic-ai/sdk";
import { writeHooks, type HookRequest } from "./claude.js";
import { analyzeSong, timeLyrics, type Analysis } from "./analyze.js";
import { authConfigured, currentUser, signInWithGoogle } from "./auth.js";
import { planRelease, MARKETS, TEMPLATES, type MarketCode, type PlanRequest } from "./plan.js";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { createReadStream, existsSync } from "node:fs";
import { extname, join } from "node:path";
import { Readable } from "node:stream";

const UPLOADS = join(process.cwd(), "uploads");
await mkdir(UPLOADS, { recursive: true });
type Song = Analysis & { songId: string; file: string; title?: string; artist?: string };
const songPath = (id: string) => join(UPLOADS, `${id}.json`);
async function loadSong(id: string): Promise<Song | null> {
  if (!/^[a-f0-9-]{36}$/.test(id) || !existsSync(songPath(id))) return null;
  return JSON.parse(await readFile(songPath(id), "utf8"));
}

const app = new Hono();
app.use("*", cors({ origin: (o) => o ?? "*" }));

app.get("/health", (c) => c.json({ ok: true, service: "earcut-be", auth: authConfigured() }));

// POST /auth/google { credential }  (ID token from Google Identity Services) -> { token, user }
app.post("/auth/google", async (c) => {
  const { credential } = (await c.req.json().catch(() => ({}))) as { credential?: string };
  if (!credential) return c.json({ error: "credential is required" }, 400);
  try {
    return c.json(await signInWithGoogle(credential));
  } catch (err) {
    return c.json({ error: (err as Error).message }, authConfigured() ? 401 : 503);
  }
});

app.get("/auth/me", async (c) => {
  const user = await currentUser(c);
  return user ? c.json({ user }) : c.json({ error: "not signed in" }, 401);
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

// Stubs — implemented next (see API.md)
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
    const song: Song = {
      songId, file, ...analysis,
      title: typeof form.title === "string" ? form.title : undefined,
      artist: typeof form.artist === "string" ? form.artist : undefined,
    };
    await writeFile(songPath(songId), JSON.stringify(song));
    const { file: _f, ...pub } = song;
    return c.json(pub);
  } catch (err) {
    return c.json({ error: (err as Error).message }, 422);
  }
});

app.get("/songs/:id", async (c) => {
  const song = await loadSong(c.req.param("id"));
  if (!song) return c.json({ error: "song not found" }, 404);
  const { file: _f, ...pub } = song;
  return c.json(pub);
});

// PATCH /songs/:id  { hook?: {start,end}, lyrics?: string }  — user moves the hook handles or edits lyrics
app.patch("/songs/:id", async (c) => {
  const song = await loadSong(c.req.param("id"));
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
  await writeFile(songPath(song.songId), JSON.stringify(song));
  const { file: _f, ...pub } = song;
  return c.json(pub);
});

app.get("/songs/:id/audio", async (c) => {
  const song = await loadSong(c.req.param("id"));
  if (!song) return c.json({ error: "song not found" }, 404);
  const type = song.file.endsWith(".wav") ? "audio/wav" : song.file.endsWith(".m4a") ? "audio/mp4" : "audio/mpeg";
  return new Response(Readable.toWeb(createReadStream(song.file)) as ReadableStream, { headers: { "content-type": type } });
});
app.get("/markets", (c) => c.json({ markets: MARKETS, templates: TEMPLATES }));

// POST /plan  { songId? | artist+title, genre?, lyrics?, markets: MarketCode[], templates?, postsPerMarket? }
//   -> { planId, song, markets: MarketPlan[], errors }
app.post("/plan", async (c) => {
  const body = (await c.req.json()) as Partial<PlanRequest> & { songId?: string };
  const song = body.songId ? await loadSong(body.songId) : null;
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
    const plan = { planId, songId: body.songId, song: { artist, title }, createdAt: new Date().toISOString(), ...result };
    await writeFile(join(UPLOADS, `plan-${planId}.json`), JSON.stringify(plan));
    return c.json(plan);
  } catch (err) {
    if (err instanceof Anthropic.APIError) return c.json({ error: `Claude API error ${err.status}` }, 502);
    return c.json({ error: (err as Error).message }, 500);
  }
});

app.get("/plan/:id", async (c) => {
  const id = c.req.param("id");
  const f = join(UPLOADS, `plan-${id}.json`);
  if (!/^[a-f0-9-]{36}$/.test(id) || !existsSync(f)) return c.json({ error: "plan not found" }, 404);
  return c.json(JSON.parse(await readFile(f, "utf8")));
});

app.post("/pack", (c) => c.json({ error: "not implemented yet" }, 501));
app.post("/render", (c) => c.json({ error: "not implemented yet" }, 501));

const port = Number(process.env.PORT ?? 8787);
serve({ fetch: app.fetch, port }, () => console.log(`earcut-be on http://localhost:${port}`));
