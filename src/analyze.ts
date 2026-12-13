import { spawn } from "node:child_process";

// Song analysis without external services: ffmpeg decodes, we compute energy,
// tempo, beat grid, a hook window and evenly timed lyric lines.

const SR = 22050; // analysis sample rate (mono)
const HOP = 512; // samples per frame (~23 ms)
const FPS = SR / HOP;

export type LyricLine = { t: number; end: number; text: string };
export type Analysis = {
  lrc?: string; // the original timed lyrics, so moving the hook re-picks lines with real timings
  durationSec: number;
  bpm: number;
  beats: number[]; // seconds
  bars: number[]; // seconds, every 4th beat
  hook: { start: number; end: number; score: number };
  highlights?: { start: number; end: number; score: number }[]; // other strong moments, so each video can use a different one
  lyrics: LyricLine[];
  lyricArchive?: LyricLine[]; // timed lines from previously selected sections
  peaks: number[]; // 0..1, for drawing the waveform
};

export function decodeToPcm(file: string): Promise<Float32Array> {
  return new Promise((resolve, reject) => {
    const ff = spawn("ffmpeg", ["-v", "error", "-i", file, "-ac", "1", "-ar", String(SR), "-f", "f32le", "pipe:1"]);
    const chunks: Buffer[] = [];
    let err = "";
    ff.stdout.on("data", (d: Buffer) => chunks.push(d));
    ff.stderr.on("data", (d: Buffer) => (err += d.toString()));
    ff.on("error", reject);
    ff.on("close", (code) => {
      if (code !== 0) {
        console.warn("ffmpeg could not decode", file, "-", err.trim().slice(0, 300) || `exit ${code}`);
        return reject(new Error("Couldn't read that audio. Try an MP3, WAV, M4A or MP4."));
      }
      const buf = Buffer.concat(chunks);
      const aligned = new ArrayBuffer(buf.byteLength - (buf.byteLength % 4));
      new Uint8Array(aligned).set(buf.subarray(0, aligned.byteLength));
      resolve(new Float32Array(aligned));
    });
  });
}

function rmsFrames(pcm: Float32Array): Float32Array {
  const n = Math.floor(pcm.length / HOP);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = i * HOP; j < (i + 1) * HOP; j++) s += pcm[j] * pcm[j];
    out[i] = Math.sqrt(s / HOP);
  }
  return out;
}

// Onset strength: positive change in log energy, minus a local mean.
function onsetEnvelope(rms: Float32Array): Float32Array {
  const n = rms.length;
  const log = rms.map((v) => Math.log(1e-6 + v));
  const flux = new Float32Array(n);
  for (let i = 1; i < n; i++) flux[i] = Math.max(0, log[i] - log[i - 1]);
  const w = Math.round(FPS * 0.5);
  const out = new Float32Array(n);
  let acc = 0;
  for (let i = 0; i < n; i++) {
    acc += flux[i];
    if (i >= w) acc -= flux[i - w];
    out[i] = Math.max(0, flux[i] - acc / Math.min(i + 1, w));
  }
  return out;
}

function estimateTempo(env: Float32Array): number {
  const minLag = Math.floor((60 / 180) * FPS);
  const maxLag = Math.ceil((60 / 70) * FPS);
  const scores: number[] = [];
  for (let lag = minLag; lag <= maxLag; lag++) {
    let s = 0;
    for (let i = lag; i < env.length; i++) s += env[i] * env[i - lag];
    scores[lag] = s / (env.length - lag);
  }
  // Prefer tempos near 120 BPM a little (log-Gaussian weight), as most pop sits 85-170.
  let best = minLag;
  let bestScore = -Infinity;
  for (let lag = minLag; lag <= maxLag; lag++) {
    const bpm = (60 * FPS) / lag;
    const w = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 120) / 0.9, 2));
    const sc = scores[lag] * w;
    if (sc > bestScore) (bestScore = sc), (best = lag);
  }
  // Half-time grooves (hip-hop, ballads) often autocorrelate at double speed: above 150 BPM,
  // take the half tempo when it explains the rhythm nearly as well.
  const half = best * 2;
  if ((60 * FPS) / best > 150 && half <= maxLag + 1) {
    const hs = Math.max(scores[half - 1] ?? 0, scores[half] ?? 0, scores[half + 1] ?? 0);
    if (hs >= 0.7 * scores[best]) best = scores[half - 1] > scores[half] ? half - 1 : scores[half + 1] > scores[half] ? half + 1 : half;
  }
  // Parabolic refinement for sub-frame precision.
  const a = scores[best - 1] ?? scores[best];
  const b = scores[best];
  const c = scores[best + 1] ?? scores[best];
  const d = a - 2 * b + c;
  const refined = d !== 0 ? best + (0.5 * (a - c)) / d : best;
  return (60 * FPS) / refined;
}

// Jointly refine tempo (±3 BPM, 0.05 steps) and phase so the grid doesn't drift over a full song.
function beatGrid(env: Float32Array, roughBpm: number, durationSec: number): { bpm: number; beats: number[] } {
  const comb = (period: number, phase: number) => {
    let s = 0;
    for (let t = phase; t < env.length; t += period) {
      const i = Math.round(t);
      s += Math.max(env[i - 1] ?? 0, env[i] ?? 0, env[i + 1] ?? 0);
    }
    return s;
  };
  let best = { bpm: roughBpm, phase: 0, score: -1 };
  for (let bpm = roughBpm - 3; bpm <= roughBpm + 3; bpm += 0.05) {
    const period = (60 / bpm) * FPS;
    for (let phase = 0; phase < period; phase += 1) {
      const sc = comb(period, phase);
      if (sc > best.score) best = { bpm, phase, score: sc };
    }
  }
  // Sub-frame phase polish.
  const period = (60 / best.bpm) * FPS;
  for (let phase = best.phase - 1; phase <= best.phase + 1; phase += 0.1) {
    if (phase < 0) continue;
    const sc = comb(period, phase);
    if (sc > best.score) best = { ...best, phase, score: sc };
  }
  const beats: number[] = [];
  for (let t = best.phase; t / FPS < durationSec; t += period) beats.push(+(t / FPS).toFixed(3));
  return { bpm: best.bpm, beats };
}

function findHook(rms: Float32Array, bars: number[], durationSec: number, lengthSec: number) {
  const prefix = new Float64Array(rms.length + 1);
  for (let i = 0; i < rms.length; i++) prefix[i + 1] = prefix[i] + rms[i];
  const mean = (a: number, b: number) => {
    const i = Math.max(0, Math.floor(a * FPS));
    const j = Math.min(rms.length, Math.floor(b * FPS));
    return j > i ? (prefix[j] - prefix[i]) / (j - i) : 0;
  };
  const songMean = mean(0, durationSec) || 1;
  const len = Math.min(lengthSec, durationSec);
  const candidates = bars.length ? bars : Array.from({ length: Math.floor(durationSec) }, (_, i) => i);
  let best = { start: 0, end: len, score: -Infinity };
  for (const start of candidates) {
    if (start + len > durationSec) break;
    // Skip intros: mild penalty in the first 12% of the song.
    const introPenalty = start < durationSec * 0.12 ? 0.85 : 1;
    const score = (mean(start, start + len) / songMean) * introPenalty;
    if (score > best.score) best = { start, end: start + len, score };
  }
  return { start: +best.start.toFixed(3), end: +best.end.toFixed(3), score: +best.score.toFixed(3) };
}

// The strongest moments that don't overlap the hook or each other: loud sections, with a bonus when the
// energy jumps at the start (a drop, a chorus kicking in, the crowd going up). Long sets give many.
function findHighlights(rms: Float32Array, bars: number[], durationSec: number, lengthSec: number, hook: { start: number; end: number }, max = 8) {
  const prefix = new Float64Array(rms.length + 1);
  for (let i = 0; i < rms.length; i++) prefix[i + 1] = prefix[i] + rms[i];
  const mean = (a: number, b: number) => {
    const i = Math.max(0, Math.floor(a * FPS)), j = Math.min(rms.length, Math.floor(b * FPS));
    return j > i ? (prefix[j] - prefix[i]) / (j - i) : 0;
  };
  const songMean = mean(0, durationSec) || 1;
  const len = Math.min(lengthSec, durationSec);
  const candidates = (bars.length ? bars : Array.from({ length: Math.floor(durationSec) }, (_, i) => i)).filter((s) => s + len <= durationSec);
  const scored = candidates.map((start) => ({
    start, end: start + len,
    score: mean(start, start + len) / songMean + 0.6 * Math.max(0, mean(start, start + 3) - mean(start - 3, start)) / songMean,
  })).sort((a, b) => b.score - a.score);
  const picked: { start: number; end: number; score: number }[] = [];
  const clash = (w: { start: number; end: number }) => w.start < hook.end + 2 && w.end > hook.start - 2 || picked.some((p) => w.start < p.end + 2 && w.end > p.start - 2);
  const floor = (scored[0]?.score ?? 0) * 0.75;
  for (const w of scored) {
    if (picked.length >= max || w.score < floor) break;
    if (!clash(w)) picked.push({ start: +w.start.toFixed(3), end: +w.end.toFixed(3), score: +w.score.toFixed(3) });
  }
  return picked.sort((a, b) => a.start - b.start);
}

// LRC: "[01:02.50] line" (several stamps per line allowed). Metadata tags like [ar:...] are skipped.
export function lrcLines(text: string): { t: number; text: string }[] {
  const out: { t: number; text: string }[] = [];
  for (const row of text.split(/\r?\n/)) {
    const stamps = [...row.matchAll(/\[(\d{1,2}):(\d{2}(?:[.:]\d{1,3})?)\]/g)];
    if (!stamps.length) continue;
    const words = row.replace(/\[[^\]]*\]/g, "").replace(/<\d+:\d+(?:\.\d+)?>/g, "").trim();
    for (const m of stamps) out.push({ t: Number(m[1]) * 60 + Number(m[2].replace(":", ".")), text: words });
  }
  return out.sort((a, b) => a.t - b.t);
}

// Spread lyric lines across the hook window, each starting on a bar line.
export function timeLyrics(text: string | undefined, hook: { start: number; end: number }, bars: number[]): LyricLine[] {
  const synced = lrcLines(text ?? "");
  if (synced.length) {
    // Real timings from an .lrc file: keep the lines sung during the hook.
    return synced.flatMap((l, i) => {
      const end = Math.min(synced[i + 1]?.t ?? l.t + 4, l.t + 8);
      return end > l.t && end > hook.start && l.t < hook.end && l.text ? [{ t: +l.t.toFixed(3), end: +end.toFixed(3), text: l.text }] : [];
    });
  }
  const lines = (text ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return [];
  const slots = bars.filter((b) => b >= hook.start - 0.01 && b < hook.end);
  const starts =
    slots.length >= lines.length
      ? lines.map((_, i) => slots[Math.floor((i * slots.length) / lines.length)])
      : lines.map((_, i) => hook.start + (i * (hook.end - hook.start)) / lines.length);
  return lines.map((textLine, i) => ({
    t: +starts[i].toFixed(3),
    end: +(i + 1 < lines.length ? starts[i + 1] : hook.end).toFixed(3),
    text: textLine,
  }));
}

export function lyricsForWindow(analysis: Pick<Analysis, "lrc" | "lyrics" | "lyricArchive">, window: { start: number; end: number }) {
  const timed = analysis.lrc ? timeLyrics(analysis.lrc, window, []) : [];
  if (timed.length) return timed;
  return (analysis.lyricArchive ?? analysis.lyrics).filter((line) => line.end > window.start && line.t < window.end);
}

function waveformPeaks(pcm: Float32Array, points = 240): number[] {
  const size = Math.max(1, Math.floor(pcm.length / points));
  const out: number[] = [];
  let max = 1e-6;
  for (let p = 0; p < points; p++) {
    let m = 0;
    for (let i = p * size; i < Math.min(pcm.length, (p + 1) * size); i++) m = Math.max(m, Math.abs(pcm[i]));
    out.push(m);
    max = Math.max(max, m);
  }
  return out.map((v) => +(v / max).toFixed(3));
}

export async function analyzeSong(file: string, opts: { lyrics?: string; hookLengthSec?: number } = {}): Promise<Analysis> {
  const pcm = await decodeToPcm(file);
  if (pcm.length < SR * 5) throw new Error("Audio is shorter than 5 seconds");
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) { const v = Math.abs(pcm[i]); if (v > peak) peak = v; }
  if (peak < 0.002) throw new Error("No audible sound found in this file. Check that it isn't silent or muted.");
  const durationSec = +(pcm.length / SR).toFixed(3);
  const rms = rmsFrames(pcm);
  const env = onsetEnvelope(rms);
  // Fold into 85-175 BPM: half/double-tempo mistakes are common, and for beat cuts
  // a doubled grid of a slow song still lands on the beat.
  let rough = estimateTempo(env);
  while (rough < 85) rough *= 2;
  while (rough >= 175) rough /= 2;
  const { bpm, beats } = beatGrid(env, rough, durationSec);
  const bars = beats.filter((_, i) => i % 4 === 0);
  const hook = findHook(rms, bars, durationSec, opts.hookLengthSec ?? 15);
  const highlights = findHighlights(rms, bars, durationSec, opts.hookLengthSec ?? 15, hook);
  return {
    durationSec,
    bpm: +bpm.toFixed(1),
    beats,
    bars,
    hook,
    highlights,
    lyrics: timeLyrics(opts.lyrics, hook, bars),
    ...(lrcLines(opts.lyrics ?? "").length ? { lrc: opts.lyrics!.slice(0, 50_000) } : {}),
    peaks: waveformPeaks(pcm),
  };
}
