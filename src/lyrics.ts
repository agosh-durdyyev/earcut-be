import { execFile } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { lrcLines, timeLyrics, type Analysis } from "./analyze.js";

// Lyrics when the artist didn't paste any. 1) LRCLIB, an open database of timed lyrics (matched on title, artist
// and length). 2) ElevenLabs Scribe: transcribe the vocals of the best part of the uploaded audio itself.
// Uploaders confirm they own or control the recording.

const run = promisify(execFile);
const UA = "Earcut/1.0 (https://earcut.com)";
export type Found = { text: string; from: "lrclib" | "transcribed"; synced: boolean };
type LrcRow = { trackName: string; artistName: string; duration: number; instrumental: boolean; plainLyrics: string | null; syncedLyrics: string | null };

async function lrclib(title: string, artist: string, duration: number): Promise<Found | null> {
  const pick = (r: LrcRow | null): Found | null => {
    if (!r || r.instrumental) return null;
    if (r.syncedLyrics && lrcLines(r.syncedLyrics).length >= 4) return { text: r.syncedLyrics, from: "lrclib", synced: true };
    if (r.plainLyrics?.trim()) return { text: r.plainLyrics, from: "lrclib", synced: false };
    return null;
  };
  const q = (path: string, params: Record<string, string>) =>
    fetch(`https://lrclib.net/api/${path}?${new URLSearchParams(params)}`, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(8000) })
      .then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const exact = pick((await q("get", { track_name: title, artist_name: artist, duration: String(Math.round(duration)) })) as LrcRow | null);
  if (exact) return exact;
  // Same song, slightly different edit or title spelling: nearest length within 4 s.
  const rows = ((await q("search", { track_name: title, artist_name: artist })) as LrcRow[] | null) ?? [];
  const near = rows.filter((r) => Math.abs(r.duration - duration) <= 4).sort((a, b) => Math.abs(a.duration - duration) - Math.abs(b.duration - duration));
  for (const r of near) { const f = pick(r); if (f) return f; }
  return null;
}

type Word = { text: string; start: number; end: number; type: string };
async function transcribe(file: string, from: number, to: number): Promise<Found | null> {
  const key = process.env.ELEVENLABS_API_KEY;
  if (!key) return null;
  const clip = join(tmpdir(), `earcut-stt-${randomUUID()}.mp3`);
  try {
    await run("ffmpeg", ["-v", "error", "-y", "-ss", String(from), "-t", String(to - from), "-i", file, "-ac", "1", "-ar", "16000", clip], { timeout: 60_000 });
    const fd = new FormData();
    fd.append("file", new Blob([await readFile(clip)]), "clip.mp3");
    fd.append("model_id", "scribe_v2");
    fd.append("timestamps_granularity", "word");
    fd.append("tag_audio_events", "false");
    const res = await fetch("https://api.elevenlabs.io/v1/speech-to-text", { method: "POST", headers: { "xi-api-key": key }, body: fd, signal: AbortSignal.timeout(90_000) });
    if (!res.ok) return null;
    const words = (((await res.json()) as { words?: Word[] }).words ?? []).filter((w) => w.type === "word" && w.text.trim());
    if (words.length < 4) return null;
    // Break into lines on pauses or every 7 words; write as LRC so real timings are kept.
    const lines: { t: number; words: string[] }[] = [];
    words.forEach((w, i) => {
      const last = lines.at(-1);
      if (!last || w.start - words[i - 1].end > 0.6 || last.words.length >= 7) lines.push({ t: from + w.start, words: [w.text.trim()] });
      else last.words.push(w.text.trim());
    });
    const stamp = (t: number) => `[${String(Math.floor(t / 60)).padStart(2, "0")}:${(t % 60).toFixed(2).padStart(5, "0")}]`;
    return { text: lines.map((l) => `${stamp(l.t)}${l.words.join(" ")}`).join("\n"), from: "transcribed", synced: true };
  } catch {
    return null;
  } finally {
    await rm(clip, { force: true });
  }
}

export async function findLyrics(song: { title?: string | null; artist?: string | null; durationSec: number; hook: { start: number; end: number } }, file: string): Promise<Found | null> {
  if (song.title && song.artist) {
    const hit = await lrclib(song.title, song.artist, song.durationSec);
    if (hit) return hit;
  }
  return transcribe(file, Math.max(0, song.hook.start - 2), Math.min(song.durationSec, song.hook.end + 2));
}

// Fill in an analysis that has no lyrics yet. Returns where they came from, or null.
export async function addLyrics(analysis: Analysis, meta: { title?: string | null; artist?: string | null }, file: string): Promise<Found["from"] | null> {
  if (analysis.lyrics.length) return null;
  const found = await findLyrics({ ...meta, durationSec: analysis.durationSec, hook: analysis.hook }, file).catch(() => null);
  if (!found) return null;
  analysis.lyrics = timeLyrics(found.text, analysis.hook, analysis.bars);
  if (found.synced) analysis.lrc = found.text.slice(0, 50_000);
  return analysis.lyrics.length ? found.from : null;
}
