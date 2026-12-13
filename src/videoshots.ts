import { createHash } from "node:crypto";
import { db } from "./db.js";
import { aiShotsConfigured, generateClip, planShots, shotPrompt } from "./aishots.js";
import type { Deal } from "./deal.js";

// Generated videos: every paid-partnership video gets its own shots, written by Claude from that video's
// opening line, the lyrics and the brand brief, and generated on fal (Veo 3.1 Fast). The brand's product
// appears through the shared product shots (productshots.ts); these shots set the scene around it.
// Billable: 3 shots x 4 s at ~$0.10/s = ~$1.20 per video, once per opening line.

export const SHOTS_PER_VIDEO = 3;
// Bump to regenerate every video's shots (3 = Higgsfield-style camera moves). 2 reuses the shots already paid for.
const STYLE_VERSION = Number(process.env.VIDEO_SHOTS_STYLE ?? 2);
export type VideoShot = { src: string; duration: number; line?: string; prompt: string };
export type VideoShotsState = { state: "running" | "done" | "failed"; done: number; total: number; error?: string };

export const videoShotsKey = (planId: string, market: string, index: number, hook: string, deal: Deal) =>
  createHash("sha1").update(JSON.stringify([planId, market, index, hook, deal.brand, deal.product, deal.brief, STYLE_VERSION])).digest("hex").slice(0, 20);

export async function getVideoShots(key: string): Promise<{ state?: VideoShotsState; shots: VideoShot[] }> {
  const [row] = await db()`select state, shots from video_shots where key = ${key}`;
  return { state: row?.state ?? undefined, shots: (row?.shots as VideoShot[] | null) ?? [] };
}

export async function planShotsState(keys: string[]) {
  if (!keys.length) return null;
  const rows = await db()`select state from video_shots where key in ${db()(keys)}`;
  if (!rows.length) return null;
  const states = rows.map((r) => r.state as VideoShotsState);
  const running = states.filter((s) => s.state === "running");
  return {
    state: running.length ? "running" as const : states.some((s) => s.state === "failed") ? "failed" as const : "done" as const,
    done: states.reduce((n, s) => n + (s.state === "running" ? s.done : s.total), 0),
    total: keys.length * SHOTS_PER_VIDEO,
    error: states.find((s) => s.state === "failed")?.error,
  };
}

type Input = { key: string; song: { title: string; artist: string; lyrics: { text: string }[] }; hook: string; deal: Deal; grade?: string; notes?: string; protagonist?: "woman" | "man" };

export async function startVideoShots(input: Input) {
  if (!aiShotsConfigured()) return false;
  const total = SHOTS_PER_VIDEO;
  const state: VideoShotsState = { state: "running", done: 0, total };
  const [claimed] = await db()`insert into video_shots (key, state, shots, updated_at) values (${input.key}, ${db().json(state as never)}, '[]', now())
    on conflict (key) do update set state = excluded.state, shots = '[]', updated_at = now()
      where (video_shots.state->>'state' = 'failed' and video_shots.updated_at < now() - interval '3 minutes')
         or (video_shots.state->>'state' = 'running' and video_shots.updated_at < now() - interval '15 minutes')
    returning key`;
  if (!claimed) return false;
  void generate(input, total);
  return true;
}

async function generate({ key, song, hook, deal, grade, notes, protagonist }: Input, total: number) {
  let done = 0, lastError = "";
  const save = (s: VideoShotsState, shots?: VideoShot[]) => (shots
    ? db()`update video_shots set state = ${db().json(s as never)}, shots = ${db().json(shots as never)}, updated_at = now() where key = ${key}`
    : db()`update video_shots set state = ${db().json(s as never)}, updated_at = now() where key = ${key}`).catch(() => {});
  try {
    const facts = [
      `This is shot list for ONE short video of a paid partnership with ${deal.brand} (${deal.product}).`,
      `The video opens on this line of text: ${JSON.stringify(hook)}. Shot 1 must show that moment.`,
      `Brand brief (the world to film): ${deal.brief}`,
      "Separate product close-ups are added later. People may use or hold the product naturally (a phone at the ear, a serum on the fingertips) when the brief is about using it, but never show brand names, logos or readable labels.",
      "Film it like a viral AI-cinema clip: every shot uses one bold signature camera move (crash zoom in, fast 360 orbit, FPV drone fly-through, whip pan, dolly zoom, snorricam, low-angle push-in, overhead top-down spin, slow-motion reveal). Vary the moves across the shots. Dramatic, high-contrast cinematic light, full-frame vertical, no text anywhere.",
      protagonist === "man"
        ? "One fictional protagonist ties the video together: a young man around thirty, invented for this video, the band's stand-in. He must not resemble the artist, any band member or any real or famous person. Show him in profile, from behind, in silhouette, or with his face partly hidden; he never looks into the lens."
        : "One fictional protagonist ties the video together: a young woman in her late twenties, invented for this video. She must not resemble the artist or any real or famous person. Show her in profile, from behind, in silhouette, or with her face partly hidden; she never looks into the lens.",
    ].join("\n");
    const plan = await planShots(song, total, { facts, notes });
    if (plan.shots.length < total) throw new Error("the shot list is incomplete");
    const results = await Promise.all(plan.shots.slice(0, total).map(async (s): Promise<VideoShot | null> => {
      const p = shotPrompt(s, plan.world, grade ?? "film");
      try { return { ...await generateClip(p), line: s.line.trim() || undefined, prompt: p }; }
      catch (err) {
        const e = err as Error & { status?: number; body?: unknown };
        lastError = `${e.message} ${JSON.stringify(e.body ?? "")}`;
        console.warn("video shot failed:", e.status ?? "", e.message, JSON.stringify(e.body ?? "").slice(0, 300));
        return null;
      } finally { done++; await save({ state: "running", done, total }); }
    }));
    const shots = results.filter((s): s is VideoShot => s !== null);
    if (shots.length < 2) throw new Error(/balance|locked/i.test(lastError) ? "fal.ai has no credit left. Top up, then build again." : "too few shots were generated");
    await save({ state: "done", done: total, total }, shots);
  } catch (err) {
    await save({ state: "failed", done, total, error: (err as Error).message.slice(0, 200) });
  }
}
