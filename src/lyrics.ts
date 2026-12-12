import { execFile } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { timeLyrics, type Analysis, type LyricLine } from "./analyze.js";

// Lyrics when the artist didn't paste any. 1) LRCLIB, an open database of timed lyrics (matched on title, artist
// and length). 2) ElevenLabs Scribe: transcribe the vocals of the best part of the uploaded audio itself.
// Uploaders confirm they own or control the recording.

const run = promisify(execFile);
const UA = "Earcut/1.0 (https://earcut.com)";
type Found = { text: string; from: "lrclib" } | { lines: LyricLine[]; from: "transcribed" };
type LrcRow = { trackName: string; artistName: string; duration: number; instrumental: boolean; syncedLyrics: string | null };

async function lrclib(title: string, artist: string, duration: number, window: { start: number; end: number }): Promise<Found | null> {
  const fits = (row: LrcRow | null): row is LrcRow & { syncedLyrics: string } => !!row?.syncedLyrics && !row.instrumental
    && /\[\d{1,2}:\d{2}/.test(row.syncedLyrics) && timeLyrics(row.syncedLyrics, window, []).length > 0;
  const q = (path: string, params: Record<string, string>) =>
    fetch(`https://lrclib.net/api/${path}?${new URLSearchParams(params)}`, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(8000) })
      .then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const exact = (await q("get", { track_name: title, artist_name: artist, duration: String(Math.round(duration)) })) as LrcRow | null;
  if (fits(exact)) return { text: exact.syncedLyrics, from: "lrclib" };
  // Match the credit and title as well as duration before using a search result.
  const rows = ((await q("search", { track_name: title, artist_name: artist })) as LrcRow[] | null) ?? [];
  const normalize = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const near = rows.filter((r) => Math.abs(r.duration - duration) <= 4 && normalize(r.trackName) === normalize(title) && normalize(r.artistName) === normalize(artist))
    .sort((a, b) => Math.abs(a.duration - duration) - Math.abs(b.duration - duration)).find(fits);
  return near ? { text: near.syncedLyrics, from: "lrclib" } : null;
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
    const words = (((await res.json()) as { words?: Word[] }).words ?? []).filter((w) => w.type === "word" && w.text.trim()
      && Number.isFinite(w.start) && Number.isFinite(w.end) && w.end > w.start && w.end > 0 && w.start < to - from);
    if (!words.length) return null;
    // Keep actual ends so a verse isn't carried over a silent break or into a later selection.
    const lines: { t: number; end: number; words: string[] }[] = [];
    for (const w of words) {
      const last = lines.at(-1);
      const end = Math.min(to, from + w.end);
      if (!last || from + w.start - last.end > 0.6 || last.words.length >= 7) lines.push({ t: Math.max(from, from + w.start), end, words: [w.text.trim()] });
      else { last.end = end; last.words.push(w.text.trim()); }
    }
    return { lines: lines.map(({ t, end, words: line }) => ({ t, end, text: line.join(" ") })), from: "transcribed" };
  } catch {
    return null;
  } finally {
    await rm(clip, { force: true });
  }
}

export async function findLyrics(song: { title?: string | null; artist?: string | null; durationSec: number; hook: { start: number; end: number } }, file: string): Promise<Found | null> {
  if (song.title && song.artist) {
    const hit = await lrclib(song.title, song.artist, song.durationSec, song.hook).catch(() => null);
    if (hit) return hit;
  }
  return transcribe(file, song.hook.start, song.hook.end);
}

// Fill in an analysis that has no lyrics yet. Returns where they came from, or null.
export async function addLyrics(analysis: Analysis, meta: { title?: string | null; artist?: string | null }, file: string, replace = false): Promise<Found["from"] | null> {
  if (analysis.lyrics.length && !replace) return null;
  const found = await findLyrics({ ...meta, durationSec: analysis.durationSec, hook: analysis.hook }, file).catch(() => null);
  if (!found) return null;
  if (found.from === "lrclib") {
    analysis.lrc = found.text.slice(0, 50_000);
    analysis.lyrics = timeLyrics(analysis.lrc, analysis.hook, analysis.bars);
  } else {
    const { start, end } = analysis.hook;
    const keep = (analysis.lyricArchive ?? analysis.lyrics).filter((line) => line.end <= start || line.t >= end);
    analysis.lyricArchive = [...keep, ...found.lines].sort((a, b) => a.t - b.t);
    analysis.lyrics = found.lines;
  }
  return analysis.lyrics.length ? found.from : null;
}
