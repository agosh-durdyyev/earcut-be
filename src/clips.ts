import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { db } from "./db.js";
import type { Clip } from "./footage.js";
import { isId, UserError } from "./store.js";

// The artist's own footage: phone clips, behind the scenes, live shows. Each upload is normalised once to a
// 720x1280 H.264 MP4 (phones often send HEVC/MOV that browsers can't play), then used as the footage pool.

const run = promisify(execFile);
export const USER_CLIP_DIR = join(process.env.UPLOAD_DIR ?? join(process.cwd(), "uploads"), "user-clips");
const PUBLIC_URL = process.env.PUBLIC_API_URL ?? "https://api.earcut.com";
export const MAX_CLIP_BYTES = 300 * 1024 * 1024;

export type UserClip = { clipId: string; name: string; duration: number; url: string; createdAt: string };
const url = (id: string) => `${PUBLIC_URL}/media/userclip/${id}.mp4`;
export const userClipFile = (id: string) => join(USER_CLIP_DIR, `${id}.mp4`);

export async function addClip(owner: string, upload: File): Promise<UserClip> {
  if (upload.size > MAX_CLIP_BYTES) throw new UserError("clips can be up to 300 MB");
  const id = randomUUID();
  await mkdir(USER_CLIP_DIR, { recursive: true });
  const raw = join(USER_CLIP_DIR, `${id}.upload`);
  const out = userClipFile(id);
  await writeFile(raw, Buffer.from(await upload.arrayBuffer()));
  try {
    try {
      await run("ffmpeg", ["-v", "error", "-y", "-i", raw, "-t", "60",
        "-vf", "scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,fps=30",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p", "-an", "-movflags", "+faststart", out], { timeout: 180_000 });
    } catch {
      throw new UserError("couldn't read that video; try an MP4 or MOV");
    }
    const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", out], { timeout: 10_000 });
    const duration = Math.round(Number(stdout.trim()) * 100) / 100;
    if (!(duration >= 1)) { await rm(out, { force: true }); throw new UserError("clips need to be at least 1 second long"); }
    const name = (upload.name || "clip").slice(0, 120);
    const [row] = await db()`insert into clips (id, owner_id, name, file, duration) values (${id}, ${owner}, ${name}, ${out}, ${duration}) returning created_at`;
    return { clipId: id, name, duration, url: url(id), createdAt: row.created_at };
  } finally {
    await rm(raw, { force: true });
  }
}

export async function listClips(owner: string): Promise<UserClip[]> {
  const rows = await db()`select id, name, duration, created_at from clips where owner_id = ${owner} order by created_at desc limit 200`;
  return rows.map((r) => ({ clipId: r.id, name: r.name, duration: r.duration, url: url(r.id), createdAt: r.created_at }));
}

export async function deleteClip(owner: string, id: string) {
  if (!isId(id)) return false;
  const [r] = await db()`delete from clips where id = ${id} and owner_id = ${owner} returning file`;
  if (r) await rm(r.file, { force: true });
  return !!r;
}

// Each clip is its own pool, so the cutter alternates between clips.
export async function clipPools(owner: string): Promise<Clip[][]> {
  const clips = await listClips(owner);
  return clips.map((c) => [{ id: c.clipId, src: c.url, duration: c.duration, author: "", page: "", query: c.name }]);
}

// A music video uploaded as the song: audio out for analysis, picture as a vertical 720x1280 copy for the cuts.
export async function splitMusicVideo(input: string, audioOut: string): Promise<{ src: string; duration: number }> {
  await run("ffmpeg", ["-v", "error", "-y", "-i", input, "-vn", "-ac", "2", "-ar", "44100", "-b:a", "192k", audioOut], { timeout: 180_000 });
  await mkdir(USER_CLIP_DIR, { recursive: true });
  const id = randomUUID();
  const out = userClipFile(id);
  await run("ffmpeg", ["-v", "error", "-y", "-i", input, "-t", "1200",
    "-vf", "scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,fps=30",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "26", "-pix_fmt", "yuv420p", "-an", "-movflags", "+faststart", out], { timeout: 600_000 });
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", out], { timeout: 10_000 });
  return { src: url(id), duration: Math.round(Number(stdout.trim()) * 100) / 100 };
}
